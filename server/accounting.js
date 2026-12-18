/**
 * Accounting: the purchase ledger, the VAT return worksheet and a simple profit report.
 *
 * What this is for. A VAT-registered shop in the Bahamas files a VAT return online with the Department
 * of Inland Revenue. The return needs the shop's sales split into standard-rated, zero-rated and exempt,
 * the VAT collected on them (output tax), and the VAT paid to suppliers and at customs (input tax). The
 * till already knows the sales. This module adds the missing half, the purchases, and puts both together
 * in a worksheet that shows what to type into the Department's portal and when it is due.
 *
 * What it is not. It does not file anything and it is not tax advice. Every figure is a worksheet figure
 * to be checked by the shop's accountant before it goes on a return.
 *
 * Rules kept from the rest of the server:
 *  - Money is whole cents. Nothing is deleted: a wrong bill is voided with a reason and entered again.
 *  - Every change is written to the audit log with who, which register and what.
 *  - Sales figures follow the till's own rules (a discount reduces the VAT in proportion), and a day
 *    means the shop's local day, not UTC, so a sale rung up at 8pm lands on the right day.
 *
 * Where the rules come from (checked against the Department of Inland Revenue's own pages):
 *  - A return and its payment are due within 21 days after the end of the VAT period.
 *  - Output tax is declared for the period of the sale; input tax is reclaimed only with the supplier's
 *    VAT invoice or the customs entry in hand, otherwise on the next return once it is held.
 *  - Under the cash accounting scheme output and input tax are declared in the period the money moves.
 *  - Records are kept for five years.
 */

const { nowIso, addAudit, nextDocumentNumber, resolveRegister } = require("./db");
const { getSettings } = require("./settings");
const tax = require("./tax");

const DUE_DAYS = 21; // Department of Inland Revenue: return and payment due within 21 days of period end.
const MAX_PERIOD_DAYS = 366;
const KINDS = ["stock", "operating", "capital", "import"];
const KIND_LABEL = { stock: "Stock for resale", operating: "Operating cost", capital: "Capital item", import: "Import (customs)" };
const SCHEMES = ["cash", "invoice"];
const FREQUENCIES = ["monthly", "quarterly"];
const PREF_DEFAULTS = { vatScheme: "cash", vatFilingFrequency: "quarterly" };

const fail = (status, error) => ({ ok: false, status, error });
const text = (v, max) => String(v == null ? "" : v).trim().slice(0, max);
const pad = (n) => String(n).padStart(2, "0");
const who = (ctx) => (ctx && ctx.actor) || "Counter";

function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec(result && result.ok === false ? "ROLLBACK" : "COMMIT");
    return result;
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    throw err;
  }
}

// ---- dates -------------------------------------------------------------------------------------

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function validDate(s) {
  if (!DATE_RE.test(String(s))) return false;
  const [y, m, d] = String(s).split("-").map(Number);
  if (y < 2000 || y > 2100) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function addDays(dayStr, n) {
  const [y, m, d] = dayStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

function daysBetween(a, b) {
  const t = (s) => { const [y, m, d] = s.split("-").map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((t(b) - t(a)) / 86400000);
}

// The shop's own calendar day for a stored timestamp (the server runs on the shop PC, so this is local time).
function localDay(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// A UTC timestamp safely outside the local day, so a SQL range can be narrowed before filtering by local day.
function boundIso(dayStr, plusDays) {
  const [y, m, d] = dayStr.split("-").map(Number);
  return new Date(y, m - 1, d + plusDays).toISOString();
}

function parsePeriod(q) {
  const from = text(q && q.from, 10);
  const to = text(q && q.to, 10);
  if (!validDate(from) || !validDate(to)) return { error: "Choose a start and end date." };
  if (to < from) return { error: "The end date is before the start date." };
  if (daysBetween(from, to) + 1 > MAX_PERIOD_DAYS) return { error: "Choose a period of a year or less." };
  return { from, to };
}

function isWholeMonths(from, to) {
  // Starts on the 1st and ends on the last day of a month, and covers 1, 3 or 12 whole months.
  if (!from.endsWith("-01")) return false;
  if (addDays(to, 1).slice(8) !== "01") return false;
  const [fy, fm] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  const months = (ty - fy) * 12 + (tm - fm) + 1;
  return months === 1 || months === 3 || months === 12;
}

// ---- money -------------------------------------------------------------------------------------

function moneyField(v, label, max = 10000000) {
  if (v === "" || v === null || v === undefined) return { cents: 0 };
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return { error: `${label} must be a number, zero or more.` };
  if (n > max) return { error: `${label} is too large.` };
  const cents = Math.round(n * 100);
  if (Math.abs(cents / 100 - n) > 1e-6) return { error: `${label} can have at most two decimal places.` };
  return { cents };
}

const dollars = (c) => (Math.round(c) / 100).toFixed(2);

// ---- preferences (VAT scheme and filing frequency) ------------------------------------------------

function getPrefs(db) {
  const out = { ...PREF_DEFAULTS };
  for (const row of db.prepare("SELECT key, value FROM accounting_prefs").all()) {
    let v;
    try { v = JSON.parse(row.value); } catch { v = row.value; }
    if (row.key === "vatScheme" && SCHEMES.includes(v)) out.vatScheme = v;
    if (row.key === "vatFilingFrequency" && FREQUENCIES.includes(v)) out.vatFilingFrequency = v;
  }
  return out;
}

function putPrefs(db, input, ctx) {
  if (!input || typeof input !== "object") return fail(400, "Send the choices as JSON.");
  const next = {};
  if (input.vatScheme !== undefined) {
    if (!SCHEMES.includes(input.vatScheme)) return fail(400, "VAT scheme must be cash or invoice.");
    next.vatScheme = input.vatScheme;
  }
  if (input.vatFilingFrequency !== undefined) {
    if (!FREQUENCIES.includes(input.vatFilingFrequency)) return fail(400, "Filing frequency must be monthly or quarterly.");
    next.vatFilingFrequency = input.vatFilingFrequency;
  }
  if (!Object.keys(next).length) return fail(400, "Nothing to save.");
  return transaction(db, () => {
    const before = getPrefs(db);
    const ts = nowIso();
    const up = db.prepare(`
      INSERT INTO accounting_prefs (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);
    for (const [k, v] of Object.entries(next)) up.run(k, JSON.stringify(v), ts);
    const changed = Object.keys(next).filter((k) => before[k] !== next[k]);
    if (changed.length) addAudit(db, { staffId: ctx && ctx.staffId, staffName: who(ctx), action: "accounting choices saved", tableName: "accounting_prefs", detail: { changed, now: next } });
    return { ok: true, status: 200, value: getPrefs(db) };
  });
}

// ---- the purchase ledger -------------------------------------------------------------------------

function purchaseOut(r) {
  return {
    number: r.number,
    kind: r.kind,
    kindLabel: KIND_LABEL[r.kind] || r.kind,
    supplier: r.supplier,
    supplierTin: r.supplier_tin || "",
    reference: r.reference || "",
    description: r.description || "",
    category: r.category || "",
    billDate: r.bill_date,
    exCents: r.ex_cents,
    vatCents: r.vat_cents,
    totalCents: r.total_cents,
    haveInvoice: Boolean(r.have_invoice),
    claimable: Boolean(r.claimable),
    claimNote: r.claim_note || "",
    paidDate: r.paid_date || "",
    paidMethod: r.paid_method || "",
    status: r.status,
    voidReason: r.void_reason || "",
    voidedBy: r.voided_by || "",
    voidedAt: r.voided_at || "",
    staffName: r.staff_name || "",
    deliveryId: r.receiving_id || "",
    createdAt: r.created_at
  };
}

// opts.inTransaction: the caller already holds the database transaction (receiving a delivery creates its bill in the same
// all-or-nothing step), so this must not open another. opts.receivingId links the bill to the delivery.
function createPurchase(db, input, ctx, opts) {
  const options = opts || {};
  const run = (fn) => (options.inTransaction ? fn() : transaction(db, fn));
  if (!input || typeof input !== "object") return fail(400, "Send the bill as JSON.");

  const kind = text(input.kind || "operating", 20);
  if (!KINDS.includes(kind)) return fail(400, "Kind must be stock, operating, capital or import.");
  const supplier = text(input.supplier, 120);
  if (!supplier) return fail(400, "Enter the supplier's name.");
  const billDate = text(input.billDate, 10);
  if (!validDate(billDate)) return fail(400, "Enter the date on the bill.");
  if (billDate > addDays(localDay(nowIso()), 7)) return fail(400, "That bill date is in the future.");

  const ex = moneyField(input.exAmount, "The amount before VAT");
  if (ex.error) return fail(400, ex.error);
  const vat = moneyField(input.vatAmount, "The VAT");
  if (vat.error) return fail(400, vat.error);
  if (ex.cents === 0 && vat.cents === 0) return fail(400, "Enter the amount of the bill.");
  if (vat.cents > ex.cents) return fail(400, "The VAT cannot be more than the amount before VAT. Check the two amounts.");

  const paidDate = text(input.paidDate, 10) || null;
  if (paidDate && !validDate(paidDate)) return fail(400, "Enter the date it was paid, or leave it empty if it is not paid yet.");
  if (paidDate && paidDate > addDays(localDay(nowIso()), 1)) return fail(400, "The payment date is in the future.");

  const reference = text(input.reference, 60);
  const category = text(input.category, 60) || (kind === "operating" ? "General" : "");
  const clientRef = text(input.clientRef, 64);
  const haveInvoice = input.haveInvoice === undefined ? true : Boolean(input.haveInvoice);
  const claimable = input.claimable === undefined ? true : Boolean(input.claimable);

  return run(() => {
    if (clientRef) {
      const dup = db.prepare("SELECT * FROM purchases WHERE client_ref = ?").get(clientRef);
      if (dup) return { ok: true, status: 200, duplicate: true, value: purchaseOut(dup) };
    }
    const key = supplier.toLowerCase();
    if (reference) {
      const same = db.prepare("SELECT number FROM purchases WHERE supplier_key = ? AND lower(reference) = lower(?) AND status = 'active'").get(key, reference);
      if (same) return fail(409, `This bill (${supplier}, ${reference}) is already entered as ${same.number}. Void that one first if it was wrong.`);
    }
    const reg = resolveRegister(db, ctx && ctx.register);
    const ts = nowIso();
    const number = nextDocumentNumber(db, reg.id, "purchase", "B");
    const info = db.prepare(`
      INSERT INTO purchases (number, kind, supplier, supplier_key, supplier_tin, reference, description, category, bill_date,
        ex_cents, vat_cents, total_cents, have_invoice, claimable, claim_note, paid_date, paid_method, status,
        register_id, staff_id, staff_name, client_ref, created_at, updated_at, receiving_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)
    `).run(number, kind, supplier, key, text(input.supplierTin, 40) || null, reference || null, text(input.description, 300) || null,
      category || null, billDate, ex.cents, vat.cents, ex.cents + vat.cents, haveInvoice ? 1 : 0, claimable ? 1 : 0,
      text(input.claimNote, 200) || null, paidDate, paidDate ? (text(input.paidMethod, 20) || null) : null,
      reg.id, (ctx && ctx.staffId) || null, who(ctx), clientRef || null, ts, ts, options.receivingId || null);
    addAudit(db, {
      staffId: ctx && ctx.staffId, staffName: who(ctx), registerId: reg.id, action: "bill entered", tableName: "purchases", recordId: number,
      detail: { supplier, reference, kind, billDate, exCents: ex.cents, vatCents: vat.cents, paid: Boolean(paidDate), ...(options.receivingId ? { delivery: options.receivingId } : {}) }
    });
    const row = db.prepare("SELECT * FROM purchases WHERE id = ?").get(Number(info.lastInsertRowid));
    return { ok: true, status: 201, value: purchaseOut(row) };
  });
}

function payPurchase(db, number, input, ctx) {
  const paidDate = text(input && input.paidDate, 10) || localDay(nowIso());
  if (!validDate(paidDate)) return fail(400, "Enter the date it was paid.");
  if (paidDate > addDays(localDay(nowIso()), 1)) return fail(400, "The payment date is in the future.");
  return transaction(db, () => {
    const row = db.prepare("SELECT * FROM purchases WHERE number = ?").get(String(number));
    if (!row) return fail(404, "That bill was not found.");
    if (row.status !== "active") return fail(409, "That bill was voided.");
    if (row.paid_date) return fail(409, `That bill was already marked paid on ${row.paid_date}.`);
    const reg = resolveRegister(db, ctx && ctx.register);
    db.prepare("UPDATE purchases SET paid_date = ?, paid_method = ?, updated_at = ? WHERE id = ?")
      .run(paidDate, text(input && input.paidMethod, 20) || null, nowIso(), row.id);
    addAudit(db, { staffId: ctx && ctx.staffId, staffName: who(ctx), registerId: reg.id, action: "bill marked paid", tableName: "purchases", recordId: row.number, detail: { paidDate } });
    return { ok: true, status: 200, value: purchaseOut(db.prepare("SELECT * FROM purchases WHERE id = ?").get(row.id)) };
  });
}

function voidPurchase(db, number, input, ctx) {
  const reason = text(input && input.reason, 200);
  if (!reason) return fail(400, "A reason is required.");
  return transaction(db, () => {
    const row = db.prepare("SELECT * FROM purchases WHERE number = ?").get(String(number));
    if (!row) return fail(404, "That bill was not found.");
    if (row.status === "void") return fail(409, "That bill is already voided.");
    const reg = resolveRegister(db, ctx && ctx.register);
    const ts = nowIso();
    db.prepare("UPDATE purchases SET status = 'void', void_reason = ?, voided_by = ?, voided_at = ?, updated_at = ? WHERE id = ?")
      .run(reason, who(ctx), ts, ts, row.id);
    addAudit(db, { staffId: ctx && ctx.staffId, staffName: who(ctx), registerId: reg.id, action: "bill voided", tableName: "purchases", recordId: row.number, detail: { reason, exCents: row.ex_cents, vatCents: row.vat_cents } });
    return { ok: true, status: 200, value: purchaseOut(db.prepare("SELECT * FROM purchases WHERE id = ?").get(row.id)) };
  });
}

function listPurchases(db, q) {
  const where = [];
  const args = [];
  const from = text(q && q.from, 10);
  const to = text(q && q.to, 10);
  if (from) { if (!validDate(from)) return fail(400, "The start date is not a date."); where.push("bill_date >= ?"); args.push(from); }
  if (to) { if (!validDate(to)) return fail(400, "The end date is not a date."); where.push("bill_date <= ?"); args.push(to); }
  const kind = text(q && q.kind, 20);
  if (kind) { if (!KINDS.includes(kind)) return fail(400, "Unknown kind."); where.push("kind = ?"); args.push(kind); }
  const status = text(q && q.status, 10);
  if (status) { if (!["active", "void"].includes(status)) return fail(400, "Unknown status."); where.push("status = ?"); args.push(status); }
  if (q && String(q.unpaid) === "1") where.push("paid_date IS NULL AND status = 'active'");
  const rows = db.prepare(`SELECT * FROM purchases ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY bill_date DESC, id DESC LIMIT 2000`).all(...args);
  return { ok: true, status: 200, value: { purchases: rows.map(purchaseOut) } };
}

// ---- sales, as the return needs them --------------------------------------------------------------

/**
 * Every sale, void and return that falls on a day in [from, to], as signed amounts in cents.
 *  - a sale counts on the day it was rung up (a layaway counts on the day it is completed, as the till does);
 *  - a void takes the whole sale back out on the day it was voided;
 *  - a return takes its refund back out on the day it was made.
 * A discount reduces the sale's VAT in proportion (the till's netEx / netVat rule).
 */
function collectSales(db, from, to) {
  const lo = boundIso(from, -1);
  const hi = boundIso(to, 2);
  const inRange = (iso) => { const d = localDay(iso); return d >= from && d <= to; };
  const config = tax.configFromSettings(getSettings(db));
  const events = [];

  // Split a sale's figures across its tax classes. `classes` is Map(class -> { ex, vat }) before any discount.
  // The sale's after-discount net (netEx) and VAT are shared out so the parts add up to the whole to the cent;
  // the odd cent goes to "standard" (or to the biggest class when there is none), as the old two-way split did.
  const splitByClass = (classes, ratio, netEx, vatTotal) => {
    let remKey = classes.has("standard") ? "standard" : null;
    if (!remKey) { let big = -1; for (const [k, c] of classes) if (c.ex >= big) { big = c.ex; remKey = k; } }
    const sumVat = [...classes.values()].reduce((a, c) => a + c.vat, 0);
    const out = new Map();
    let exLeft = netEx, vatLeft = vatTotal;
    for (const [k, c] of classes) {
      if (k === remKey) continue;
      const ex = Math.round(c.ex * ratio);
      const vat = sumVat > 0 ? Math.round(vatTotal * c.vat / sumVat) : 0;
      out.set(k, { ex, vat });
      exLeft -= ex; vatLeft -= vat;
    }
    out.set(remKey, { ex: exLeft, vat: vatLeft });
    return out;
  };

  const saleRows = db.prepare(`
    SELECT s.id, s.subtotal_cents AS sub, s.tax_cents AS vat, s.total_cents AS total, s.voided, s.at, s.voided_at
    FROM sales s
    WHERE (s.at >= ? AND s.at < ?) OR (s.voided = 1 AND s.voided_at >= ? AND s.voided_at < ?)
  `).all(lo, hi, lo, hi);
  const lineClasses = db.prepare(`
    SELECT tax_class AS cls, COALESCE(SUM(line_total_cents), 0) AS ex, COALESCE(SUM(tax_cents), 0) AS vat,
      COALESCE(SUM(qty * COALESCE(cost_cents, 0)), 0) AS cost
    FROM sale_lines WHERE sale_id = ? GROUP BY tax_class
  `);

  for (const s of saleRows) {
    const gross = s.sub + s.vat;
    const ratio = gross > 0 ? s.total / gross : 1;
    const netEx = Math.round(s.sub * ratio);
    const rows = lineClasses.all(s.id);
    const classes = new Map(rows.map((r) => [r.cls || "standard", { ex: r.ex, vat: r.vat }]));
    if (!classes.size) classes.set("standard", { ex: s.sub, vat: s.vat });
    const cost = Math.round(rows.reduce((a, r) => a + r.cost, 0));
    const e = { ex: netEx, vat: s.total - netEx, classes: splitByClass(classes, ratio, netEx, s.total - netEx), cost };
    if (inRange(s.at)) events.push({ ...e, day: localDay(s.at), sign: 1, sale: true });
    if (s.voided && s.voided_at && inRange(s.voided_at)) events.push({ ...e, day: localDay(s.voided_at), sign: -1, sale: false });
  }

  const retRows = db.prepare(`
    SELECT r.id, r.created_at AS at, r.ex_vat_cents AS ex, r.vat_cents AS vat,
      COALESCE(SUM(rl.qty * COALESCE(sl.cost_cents, 0)), 0) AS cost
    FROM returns r
      LEFT JOIN return_lines rl ON rl.return_id = r.id
      LEFT JOIN sale_lines sl ON sl.id = rl.sale_line_id
    WHERE r.created_at >= ? AND r.created_at < ?
    GROUP BY r.id
  `).all(lo, hi);
  const retLines = db.prepare("SELECT tax_class AS cls, qty, unit_price_cents AS price FROM return_lines WHERE return_id = ?");

  for (const r of retRows) {
    if (!inRange(r.at)) continue;
    // How the refund divides across classes follows the value of the returned lines (before tax) and the tax they carry.
    const weights = new Map();
    for (const l of retLines.all(r.id)) {
      const cls = l.cls || "standard";
      const rate = tax.classRate(config, cls);
      const value = l.qty * l.price;
      const ex = config.pricesIncludeTax && rate > 0 ? value / (1 + rate) : value;
      const w = weights.get(cls) || { ex: 0, vat: 0 };
      w.ex += ex; w.vat += ex * rate;
      weights.set(cls, w);
    }
    if (!weights.size) weights.set("standard", { ex: r.ex, vat: r.vat });
    const allEx = [...weights.values()].reduce((a, w) => a + w.ex, 0);
    const ratio = allEx > 0 ? r.ex / allEx : 1;
    events.push({ day: localDay(r.at), sign: -1, sale: false, ex: r.ex, vat: r.vat, classes: splitByClass(weights, ratio, r.ex, r.vat), cost: Math.round(r.cost) });
  }

  // classes: class -> { ex, vat } in cents, for the whole period. standard / zero / exempt are always present.
  const totals = { invoices: 0, standardEx: 0, standardVat: 0, exemptEx: 0, zeroEx: 0, netEx: 0, cost: 0, classes: {} };
  const days = new Map();
  for (const ev of events) {
    for (const [cls, c] of ev.classes) {
      const t = totals.classes[cls] || (totals.classes[cls] = { ex: 0, vat: 0 });
      t.ex += ev.sign * c.ex;
      t.vat += ev.sign * c.vat;
    }
    const part = (cls) => ev.classes.get(cls) || { ex: 0, vat: 0 };
    const std = part("standard"), zero = part("zero"), exempt = part("exempt");
    let otherEx = 0, otherVat = 0;
    for (const [cls, c] of ev.classes) if (!["standard", "zero", "exempt"].includes(cls)) { otherEx += c.ex; otherVat += c.vat; }
    totals.standardEx += ev.sign * std.ex;
    totals.standardVat += ev.sign * std.vat;
    totals.zeroEx += ev.sign * zero.ex;
    totals.exemptEx += ev.sign * exempt.ex;
    totals.netEx += ev.sign * ev.ex;
    totals.cost += ev.sign * ev.cost;
    if (ev.sale) totals.invoices += 1;
    const d = days.get(ev.day) || { day: ev.day, invoices: 0, standardInclCents: 0, reducedInclCents: 0, zeroCents: 0, exemptCents: 0, vatCents: 0 };
    if (ev.sale) d.invoices += 1;
    d.standardInclCents += ev.sign * (std.ex + std.vat);
    d.reducedInclCents += ev.sign * (otherEx + otherVat);
    d.zeroCents += ev.sign * zero.ex;
    d.exemptCents += ev.sign * exempt.ex;
    d.vatCents += ev.sign * ev.vat;
    days.set(ev.day, d);
  }
  return { totals, days: [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1)) };
}


// What customers owed on charge accounts at the end of a day (only balances above zero; store credit is not netted off).
function accountsOwedAt(db, day) {
  const hi = boundIso(day, 2);
  const balance = new Map();
  for (const e of db.prepare("SELECT customer_id, amount_cents, created_at FROM account_entries WHERE created_at < ?").all(hi)) {
    if (localDay(e.created_at) > day) continue;
    balance.set(e.customer_id, (balance.get(e.customer_id) || 0) + e.amount_cents);
  }
  let cents = 0, count = 0;
  for (const b of balance.values()) if (b > 0) { cents += b; count += 1; }
  return { cents, count };
}

// ---- the VAT return worksheet ---------------------------------------------------------------------

function ratePercent(settings) {
  const cfg = tax.configFromSettings(settings);
  return cfg.taxes.reduce((s, t) => s + (Number(t.rate) || 0), 0);
}

function vatReturn(db, q) {
  const per = parsePeriod(q);
  if (per.error) return fail(400, per.error);
  const { from, to } = per;
  const settings = getSettings(db);
  const rate = ratePercent(settings);
  const prefs = getPrefs(db);
  const warnings = [];

  // Output side: sales.
  const sales = collectSales(db, from, to);
  const config = tax.configFromSettings(settings);
  const standardExCents = sales.totals.standardEx;
  const standardInclCents = standardExCents + sales.totals.standardVat;
  // The Department's return takes the VAT-inclusive total of each rate's sales and works the VAT out of it.
  const standardFormVat = rate > 0 ? Math.round(standardInclCents * rate / (100 + rate)) : 0;
  // The shop's own classes (reduced rates and so on), each at its own rate.
  const reduced = Object.entries(sales.totals.classes)
    .filter(([cls]) => !["standard", "zero", "exempt"].includes(cls))
    .map(([cls, c]) => {
      const ratePct = Math.round(tax.classRate(config, cls) * 10000) / 100;
      const inclCents = c.ex + c.vat;
      const def = (config.classes || []).find((x) => x.id === cls);
      return {
        id: cls, name: def ? def.name : cls, ratePercent: ratePct,
        exCents: c.ex, inclCents,
        formVatCents: ratePct > 0 ? Math.round(inclCents * ratePct / (100 + ratePct)) : 0,
        recordedVatCents: c.vat
      };
    })
    .sort((a, b) => a.ratePercent - b.ratePercent);
  const recordedVatCents = sales.totals.standardVat + reduced.reduce((a, r) => a + r.recordedVatCents, 0);
  const formVatCents = standardFormVat + reduced.reduce((a, r) => a + r.formVatCents, 0);

  // Input side: purchases, by the scheme the shop chose.
  const dateOf = (p) => (prefs.vatScheme === "cash" ? p.paid_date : p.bill_date);
  const all = db.prepare("SELECT * FROM purchases WHERE status = 'active' ORDER BY bill_date, id").all();
  const input = { operatingExCents: 0, operatingVatCents: 0, capitalExCents: 0, capitalVatCents: 0, importValueCents: 0, importVatCents: 0, heldBackVatCents: 0, notClaimedVatCents: 0 };
  const counted = [];
  const heldBack = [];
  const notClaimed = [];
  const rateCheck = [];
  for (const p of all) {
    const d = dateOf(p);
    if (!d || d < from || d > to) continue;
    const row = purchaseOut(p);
    if (!p.claimable) {
      input.notClaimedVatCents += p.vat_cents;
      notClaimed.push(row);
      counted.push({ ...row, treatment: "VAT not claimed" });
      continue;
    }
    if (!p.have_invoice) {
      input.heldBackVatCents += p.vat_cents;
      heldBack.push(row);
      counted.push({ ...row, treatment: "Held back: no VAT invoice on file" });
      continue;
    }
    if (p.kind === "import") {
      input.importValueCents += p.ex_cents;
      input.importVatCents += p.vat_cents;
    } else if (p.kind === "capital") {
      input.capitalExCents += p.ex_cents;
      input.capitalVatCents += p.vat_cents;
    } else {
      input.operatingExCents += p.ex_cents;
      input.operatingVatCents += p.vat_cents;
    }
    if (p.kind !== "import" && rate > 0 && p.vat_cents > 0 && Math.abs(p.vat_cents - Math.round(p.ex_cents * rate / 100)) > 2) rateCheck.push(row);
    counted.push({ ...row, treatment: "Claimed" });
  }
  const inputVatCents = input.operatingVatCents + input.capitalVatCents + input.importVatCents;
  input.totalClaimableVatCents = inputVatCents;

  const payableCents = formVatCents - inputVatCents;

  // Unpaid bills as at the end of the period (accounts payable).
  const unpaid = all.filter((p) => !p.paid_date && p.bill_date <= to);
  const payables = { count: unpaid.length, totalCents: unpaid.reduce((a, p) => a + p.total_cents, 0) };

  // Things the shop should look at before relying on these figures.
  if (!isWholeMonths(from, to)) warnings.push("This is not a whole month or quarter. A return covers one VAT period, so check the dates match the period you are filing.");
  if (prefs.vatScheme === "cash") {
    const waiting = all.filter((p) => !p.paid_date && p.bill_date >= from && p.bill_date <= to).length;
    if (waiting) warnings.push(`${waiting} bill(s) dated in this period are not marked paid. Under the cash scheme their VAT is claimed in the period they are paid.`);
  }
  if (heldBack.length) warnings.push(`${heldBack.length} bill(s) have no VAT invoice or customs entry on file, so their VAT ($${dollars(input.heldBackVatCents)}) is held back. Reclaim it on a later return once you hold the document.`);
  if (notClaimed.length) warnings.push(`${notClaimed.length} bill(s) are marked as VAT you are not claiming ($${dollars(input.notClaimedVatCents)}).`);
  if (rateCheck.length) warnings.push(`${rateCheck.length} bill(s) show VAT that is not ${rate}% of the amount before VAT (${rateCheck.slice(0, 5).map((r) => r.number).join(", ")}${rateCheck.length > 5 ? ", ..." : ""}). That is fine for a 5% or zero-rated item. Otherwise check the amounts against the supplier's invoice.`);
  if (sales.totals.exemptEx !== 0) warnings.push("You have VAT-exempt sales. When a business makes exempt supplies, part of its input VAT may not be claimable. Ask your accountant how to apportion it.");
  if (Math.abs(formVatCents - recordedVatCents) >= 1) warnings.push(`The VAT worked out from the VAT-inclusive total ($${dollars(formVatCents)}) differs from the VAT recorded on the receipts ($${dollars(recordedVatCents)}) by $${dollars(Math.abs(formVatCents - recordedVatCents))}, which is rounding. The Department's form works the VAT out of the inclusive total, so use the form's figure.`);

  // Layaway cancellation fees kept are not in the sales figures above.
  const lo = boundIso(from, -1);
  const hi = boundIso(to, 2);
  const fees = db.prepare("SELECT created_at AS at, fee_cents AS fee FROM layaway_cancels WHERE created_at >= ? AND created_at < ?").all(lo, hi)
    .filter((f) => { const d = localDay(f.at); return d >= from && d <= to && f.fee > 0; });
  if (fees.length) warnings.push(`${fees.length} layaway cancellation fee(s) were kept in this period ($${dollars(fees.reduce((a, f) => a + f.fee, 0))}). They are not in the sales figures. Ask your accountant how to treat them.`);

  // Sales on a customer's charge account count on the day of sale (as the till rings them up). Under the cash scheme the VAT
  // on an unpaid account sale may belong to the period the customer pays, so say how much is outstanding.
  const owed = accountsOwedAt(db, to);
  if (owed.cents > 0) warnings.push(`Customers owe $${dollars(owed.cents)} on charge accounts at the end of this period (${owed.count} account${owed.count === 1 ? "" : "s"}). Sales on account are counted on the day of the sale here. Under the cash scheme, ask your accountant whether the VAT on sales not yet paid is declared when the customer pays.`);

  return {
    ok: true,
    status: 200,
    value: {
      filing: findFiling(db, from, to),
      period: { from, to },
      dueDate: addDays(to, DUE_DAYS),
      dueRule: `Return and payment are due within ${DUE_DAYS} days after the end of the VAT period (Department of Inland Revenue).`,
      basis: { scheme: prefs.vatScheme, frequency: prefs.vatFilingFrequency, ratePercent: rate },
      output: {
        invoices: sales.totals.invoices,
        zeroRatedCents: sales.totals.zeroEx,
        exemptCents: sales.totals.exemptEx,
        standardExCents,
        standardInclCents,
        standardFormVatCents: standardFormVat,
        reduced,
        formVatCents,
        recordedVatCents,
        roundingCents: formVatCents - recordedVatCents
      },
      input,
      result: { outputVatCents: formVatCents, inputVatCents, payableCents },
      payables,
      days: sales.days,
      bills: counted,
      warnings,
      notes: [
        "Zero-rated, reduced-rate and exempt sales come from each item's tax class. If an item was in the wrong class when it sold, the figures above follow what was charged at the till, so tell your accountant.",
        "Sales count on the day they were rung up. A layaway counts on the day it is completed. A void or return reduces the day it happened.",
        "These are worksheet figures. They do not file anything. Your accountant should check them before you file, and the figures on the Department's current form in the online portal are the ones that count."
      ]
    }
  };
}

// ---- VAT return filed: the shop's note that it filed -------------------------------------------------

function filingOut(r) {
  return {
    id: r.id,
    from: r.period_from,
    to: r.period_to,
    filedOn: r.filed_on,
    reference: r.reference || "",
    paidCents: r.paid_cents,
    outputVatCents: r.output_vat_cents,
    inputVatCents: r.input_vat_cents,
    netCents: r.net_cents,
    status: r.status,
    voidReason: r.void_reason || "",
    staffName: r.staff_name || ""
  };
}

function findFiling(db, from, to) {
  const row = db.prepare("SELECT * FROM vat_filings WHERE period_from = ? AND period_to = ? AND status = 'active'").get(from, to);
  return row ? filingOut(row) : null;
}

/**
 * Record that the VAT return for a period was filed. It files nothing: it keeps the date, the Department's
 * confirmation number and the amount paid, next to the figures the worksheet showed that day. One active record
 * per period; a wrong one is voided (with a reason) and entered again.
 */
function recordFiling(db, input, ctx) {
  const per = parsePeriod(input || {});
  if (per.error) return fail(400, per.error);
  const filedOn = text(input.filedOn, 10) || localDay(nowIso());
  if (!validDate(filedOn)) return fail(400, "Enter the date you filed.");
  if (filedOn > addDays(localDay(nowIso()), 1)) return fail(400, "The filing date is in the future.");
  const paid = input.paidAmount === undefined || input.paidAmount === "" ? { cents: 0 } : moneyField(input.paidAmount, "The amount paid");
  if (paid.error) return fail(400, paid.error);
  const snap = vatReturn(db, { from: per.from, to: per.to });
  if (!snap.ok) return snap;
  return transaction(db, () => {
    if (findFiling(db, per.from, per.to)) return fail(409, "A filing is already recorded for this period. Void it first if it was wrong.");
    const reg = resolveRegister(db, ctx && ctx.register);
    const ts = nowIso();
    const r = snap.value.result;
    const info = db.prepare(`
      INSERT INTO vat_filings (period_from, period_to, filed_on, reference, paid_cents, output_vat_cents, input_vat_cents, net_cents, status,
        register_id, staff_id, staff_name, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
    `).run(per.from, per.to, filedOn, text(input.reference, 80) || null, paid.cents, r.outputVatCents, r.inputVatCents, r.payableCents,
      reg.id, (ctx && ctx.staffId) || null, who(ctx), ts, ts);
    addAudit(db, { staffId: ctx && ctx.staffId, staffName: who(ctx), registerId: reg.id, action: "vat return filed", tableName: "vat_filings",
      recordId: String(info.lastInsertRowid), detail: { from: per.from, to: per.to, filedOn, paid_cents: paid.cents, net_cents: r.payableCents } });
    return { ok: true, status: 201, value: filingOut(db.prepare("SELECT * FROM vat_filings WHERE id = ?").get(Number(info.lastInsertRowid))) };
  });
}

function voidFiling(db, id, input, ctx) {
  const reason = text(input && input.reason, 200);
  if (!reason) return fail(400, "A reason is required.");
  return transaction(db, () => {
    const row = db.prepare("SELECT * FROM vat_filings WHERE id = ?").get(Number(id));
    if (!row) return fail(404, "That filing was not found.");
    if (row.status === "void") return fail(409, "That filing is already voided.");
    const reg = resolveRegister(db, ctx && ctx.register);
    const ts = nowIso();
    db.prepare("UPDATE vat_filings SET status = 'void', void_reason = ?, voided_by = ?, voided_at = ?, updated_at = ? WHERE id = ?").run(reason, who(ctx), ts, ts, row.id);
    addAudit(db, { staffId: ctx && ctx.staffId, staffName: who(ctx), registerId: reg.id, action: "vat filing voided", tableName: "vat_filings", recordId: String(row.id), detail: { reason } });
    return { ok: true, status: 200, value: filingOut(db.prepare("SELECT * FROM vat_filings WHERE id = ?").get(row.id)) };
  });
}

function listFilings(db) {
  const rows = db.prepare("SELECT * FROM vat_filings ORDER BY period_to DESC, id DESC LIMIT 200").all();
  return { ok: true, status: 200, value: { filings: rows.map(filingOut) } };
}

// ---- bills owed to suppliers ---------------------------------------------------------------------------

/** Unpaid bills by supplier, aged by bill date (accounts payable). */
function payablesReport(db, q) {
  const asAt = text(q && q.asAt, 10) || localDay(nowIso());
  if (!validDate(asAt)) return fail(400, "The date is not a date.");
  const rows = db.prepare("SELECT * FROM purchases WHERE status = 'active' AND paid_date IS NULL AND bill_date <= ? ORDER BY bill_date, id").all(asAt);
  const buckets = ["current", "d30", "d60", "d90", "over90"];
  const bucketOf = (days) => (days <= 30 ? "current" : days <= 60 ? "d30" : days <= 90 ? "d60" : days <= 120 ? "d90" : "over90");
  const bySupplier = new Map();
  const totals = Object.fromEntries(buckets.map((b) => [b, 0]));
  totals.total = 0;
  for (const p of rows) {
    const age = daysBetween(p.bill_date, asAt);
    const b = bucketOf(age);
    const e = bySupplier.get(p.supplier_key) || { supplier: p.supplier, bills: [], ...Object.fromEntries(buckets.map((x) => [x, 0])), total: 0 };
    e[b] += p.total_cents; e.total += p.total_cents;
    e.bills.push({ ...purchaseOut(p), ageDays: age });
    totals[b] += p.total_cents; totals.total += p.total_cents;
    bySupplier.set(p.supplier_key, e);
  }
  return { ok: true, status: 200, value: { asAt, suppliers: [...bySupplier.values()].sort((a, b) => b.total - a.total), totals,
    note: "Ages count from the bill date: 0 to 30 days is current; the others are 31 to 60, 61 to 90, 91 to 120 and over 120 days." } };
}

// ---- profit (simple) -------------------------------------------------------------------------------

function profitReport(db, q) {
  const per = parsePeriod(q);
  if (per.error) return fail(400, per.error);
  const { from, to } = per;
  const sales = collectSales(db, from, to);
  const netSalesCents = sales.totals.netEx;
  const cogsCents = sales.totals.cost;
  const grossProfitCents = netSalesCents - cogsCents;

  const rows = db.prepare("SELECT * FROM purchases WHERE status = 'active' AND bill_date >= ? AND bill_date <= ?").all(from, to);
  const byCategory = new Map();
  let stockBoughtCents = 0;
  for (const p of rows) {
    if (p.kind === "stock") { stockBoughtCents += p.ex_cents; continue; }
    if (p.kind !== "operating") continue;
    // VAT that is not claimed back is a cost of the business.
    const cost = p.ex_cents + (p.claimable ? 0 : p.vat_cents);
    const c = p.category || "General";
    byCategory.set(c, (byCategory.get(c) || 0) + cost);
  }
  const expenses = [...byCategory].map(([category, cents]) => ({ category, cents })).sort((a, b) => b.cents - a.cents);
  const expensesCents = expenses.reduce((a, e) => a + e.cents, 0);

  const warnings = [];
  const noCost = db.prepare("SELECT COUNT(*) AS c FROM products WHERE active = 1 AND cost_cents = 0 AND no_track = 0").get().c;
  if (noCost) warnings.push(`${noCost} tracked item(s) have no cost on file, so their profit looks too high. Fix their cost in Inventory.`);

  return {
    ok: true,
    status: 200,
    value: {
      period: { from, to },
      netSalesCents, cogsCents, grossProfitCents,
      marginPct: netSalesCents > 0 ? Math.round(grossProfitCents / netSalesCents * 1000) / 10 : 0,
      expenses, expensesCents,
      netProfitCents: grossProfitCents - expensesCents,
      stockBoughtCents,
      warnings,
      notes: [
        "Sales are before VAT and after returns and voids. Cost of goods sold is the cost on each item when it was sold.",
        "Stock you buy is not an expense here: it becomes cost of goods sold when it sells. Capital items and imports are left out too.",
        "Expenses are by bill date and before VAT, except VAT you chose not to claim, which counts as a cost.",
        "Wages, National Insurance contributions and business licence fees are not tracked yet. Enter them as operating costs if you want them in this report."
      ]
    }
  };
}

// ---- CSV for the accountant ------------------------------------------------------------------------

function csvCell(v) {
  const s = String(v == null ? "" : v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const csvRow = (cells) => cells.map(csvCell).join(",");

function vatReturnCsv(v) {
  const o = v.output;
  const i = v.input;
  const lines = [
    csvRow(["VAT return worksheet (not a return, not tax advice)"]),
    csvRow(["Period", v.period.from, v.period.to]),
    csvRow(["Due date", v.dueDate]),
    csvRow(["VAT scheme", v.basis.scheme]),
    csvRow(["VAT rate %", v.basis.ratePercent]),
    "",
    csvRow(["OUTPUT (sales)", "Amount"]),
    csvRow(["Zero-rated supplies", dollars(o.zeroRatedCents)]),
    csvRow(["Exempt supplies", dollars(o.exemptCents)]),
    csvRow(["Standard-rated supplies (VAT included)", dollars(o.standardInclCents)]),
    csvRow(["Standard-rated supplies (before VAT)", dollars(o.standardExCents)]),
    ...(o.reduced || []).flatMap((r) => [
      csvRow([`${r.name} ${r.ratePercent}% supplies (VAT included)`, dollars(r.inclCents)]),
      csvRow([`${r.name} ${r.ratePercent}% output VAT (worked out from the inclusive total)`, dollars(r.formVatCents)])
    ]),
    csvRow(["Output VAT (worked out from the inclusive total)", dollars(o.formVatCents)]),
    csvRow(["VAT recorded on receipts", dollars(o.recordedVatCents)]),
    "",
    csvRow(["INPUT (purchases)", "Before VAT", "VAT"]),
    csvRow(["Operating and stock purchases", dollars(i.operatingExCents), dollars(i.operatingVatCents)]),
    csvRow(["Capital purchases", dollars(i.capitalExCents), dollars(i.capitalVatCents)]),
    csvRow(["Imports (customs)", dollars(i.importValueCents), dollars(i.importVatCents)]),
    csvRow(["Total input VAT claimed", "", dollars(v.result.inputVatCents)]),
    csvRow(["VAT held back (no invoice on file)", "", dollars(i.heldBackVatCents)]),
    csvRow(["VAT not claimed", "", dollars(i.notClaimedVatCents)]),
    "",
    csvRow([v.result.payableCents >= 0 ? "VAT payable" : "VAT credit", dollars(Math.abs(v.result.payableCents))]),
    "",
    csvRow(["SALES BY DAY", "Invoices", "Standard-rated incl VAT", "Reduced-rate incl VAT", "Zero-rated", "Exempt", "VAT recorded"]),
    ...v.days.map((d) => csvRow([d.day, d.invoices, dollars(d.standardInclCents), dollars(d.reducedInclCents || 0), dollars(d.zeroCents || 0), dollars(d.exemptCents), dollars(d.vatCents)])),
    "",
    csvRow(["BILLS IN THIS PERIOD", "Number", "Kind", "Supplier", "Reference", "Bill date", "Paid date", "Before VAT", "VAT", "Treatment"]),
    ...v.bills.map((b) => csvRow(["", b.number, b.kindLabel, b.supplier, b.reference, b.billDate, b.paidDate, dollars(b.exCents), dollars(b.vatCents), b.treatment]))
  ];
  return lines.join("\r\n") + "\r\n";
}

function purchasesCsv(list) {
  const head = ["Number", "Status", "Kind", "Supplier", "Supplier TIN", "Reference", "Category", "Description", "Bill date", "Paid date", "Before VAT", "VAT", "Total", "VAT invoice on file", "VAT claimable", "Void reason"];
  const rows = list.map((p) => csvRow([p.number, p.status, p.kindLabel, p.supplier, p.supplierTin, p.reference, p.category, p.description, p.billDate, p.paidDate, dollars(p.exCents), dollars(p.vatCents), dollars(p.totalCents), p.haveInvoice ? "yes" : "no", p.claimable ? "yes" : "no", p.voidReason]));
  return [csvRow(head), ...rows].join("\r\n") + "\r\n";
}

module.exports = {
  KINDS, DUE_DAYS,
  createPurchase, payPurchase, voidPurchase, listPurchases,
  recordFiling, voidFiling, listFilings, payablesReport,
  getPrefs, putPrefs,
  vatReturn, profitReport, vatReturnCsv, purchasesCsv,
  // for tests
  collectSales, localDay, addDays, validDate
};
