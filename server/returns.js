/**
 * Returns and voids.
 *
 * - A return is a new record; the sale is never edited or deleted. Items go back
 *   into stock and the refund goes back the way the sale was paid (a split sale is
 *   refunded to card and cash in the same proportions).
 * - A void marks the whole sale as cancelled (with who, when, where and why) and puts
 *   its items back into stock. A sale that already has returns cannot be voided, and a
 *   voided sale cannot be returned.
 * - The refund amounts follow the till's own rules exactly: a partial return refunds
 *   the returned lines' share (after any discount); the return that finishes the sale
 *   refunds exactly what is left, so refunds never add up to more or less than was paid.
 * - Both are saved in one all-or-nothing step, and every one is written to the audit log.
 *   A return can be sent twice safely (same clientRef): it is applied once.
 */

const { nowIso, addAudit, nextDocumentNumber, resolveRegister } = require("./db");
const { getSettings } = require("./settings");
const { saleOut, returnsFor } = require("./sales");
const tax = require("./tax");
const accounts = require("./accounts");

const { r2, r3, toCents } = tax;

function fail(status, error) {
  return { ok: false, status, error };
}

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

const text = (v, max) => String(v == null ? "" : v).trim().slice(0, max);

// ---- the till's refund rules (ported from app.js, and tested against it) ------

function returnedQty(priorReturns, sku) {
  return priorReturns.reduce((n, r) => n + r.lines.filter((l) => l.sku === sku && !l.extra).reduce((a, l) => a + l.qty, 0), 0);
}

function refundFor(sale, priorReturns, picks, config, extras = []) {
  const base = refundForPicks(sale, priorReturns, picks, config);
  // Items added to the return that are not on the receipt: refunded at their price, with no sale discount applied.
  let xe = 0, xv = 0, xi = 0;
  extras.forEach((x) => { const a = tax.lineAmounts({ price: x.price, qty: x.qty, exempt: x.exempt, taxClass: x.taxClass }, config); xe += a.exVat; xv += a.vat; xi += a.incVat; });
  return { exVat: r2(base.exVat + xe), vat: r2(base.vat + xv), refund: r2(base.refund + xi) };
}

// What the items added to earlier returns (not on the receipt) refunded. That money is not part of this sale, so it must not
// count against what is left to refund on the receipt.
function extrasPaid(priorReturns, config) {
  let ex = 0, vat = 0, inc = 0;
  priorReturns.forEach((r) => (r.lines || []).filter((l) => l.extra).forEach((l) => {
    const a = tax.lineAmounts({ price: l.price, qty: l.qty, exempt: l.exempt, taxClass: l.taxClass }, config);
    ex += a.exVat; vat += a.vat; inc += a.incVat;
  }));
  return { exVat: r2(ex), vat: r2(vat), refund: r2(inc) };
}

function refundForPicks(sale, priorReturns, picks, config) {
  if (!picks.length) return { exVat: 0, vat: 0, refund: 0 };
  const xp = extrasPaid(priorReturns, config);
  const priorEx = r2(priorReturns.reduce((a, r) => a + r.exVat, 0) - xp.exVat);
  const priorVat = r2(priorReturns.reduce((a, r) => a + r.vat, 0) - xp.vat);
  const priorRef = r2(priorReturns.reduce((a, r) => a + r.refund, 0) - xp.refund);
  // "Does this return finish the sale?" The till compares raw decimals here, so for measured goods
  // (0.1 + 0.2 is 0.30000000000000004) it sometimes misses the finish and refunds a cent too little.
  // Comparing to 3 decimals fixes that; for whole-number items the answers are identical.
  const finishes = sale.items.every((i) =>
    r3(returnedQty(priorReturns, i.sku) + (picks.find((p) => p.line.sku === i.sku)?.qty || 0)) >= r3(i.qty));
  const net = tax.netOfDiscount(sale);
  if (finishes) return { exVat: r2(net.netEx - priorEx), vat: r2(net.netVat - priorVat), refund: r2(sale.total - priorRef) };
  const gross = sale.subtotal + sale.vat;
  const ratio = gross > 0 ? sale.total / gross : 1;
  let ex = 0, vat = 0, inc = 0;
  picks.forEach(({ line, qty }) => {
    const a = tax.lineAmounts({ price: line.price, qty, exempt: line.exempt, taxClass: line.taxClass }, config);
    ex += a.exVat; vat += a.vat; inc += a.incVat;
  });
  return { exVat: r2(ex * ratio), vat: r2(vat * ratio), refund: Math.min(r2(inc * ratio), r2(sale.total - priorRef)) };
}

// Pay the refund back by the methods the sale was paid with, in proportion.
function splitRefund(paymentsIn, amount) {
  // The credit part of an exchange sale was money taken on the earlier sale: it goes back as cash.
  const payments = paymentsIn.map((p) => (p.method === "Exchange credit" ? { ...p, method: "Cash" } : p));
  const total = payments.reduce((a, p) => a + p.amount, 0) || 1;
  let left = r2(amount);
  return payments.map((p, i) => {
    const a = i === payments.length - 1 ? left : r2(amount * p.amount / total);
    left = r2(left - a);
    return { method: p.method, amount: a };
  });
}

// ---- stock ------------------------------------------------------------------

function putBack(db, skuQty, ts) {
  const updated = [];
  for (const [sku, qty] of skuQty) {
    const p = db.prepare("SELECT * FROM products WHERE sku = ?").get(sku);
    if (!p || p.no_track) continue;
    db.prepare("UPDATE products SET stock = ?, version = version + 1, updated_at = ? WHERE id = ?").run(r3(p.stock + qty), ts, p.id);
    const now = db.prepare("SELECT sku, stock, version FROM products WHERE id = ?").get(p.id);
    updated.push({ sku: now.sku, stock: now.stock, version: now.version });
  }
  return updated;
}

// ---- return -----------------------------------------------------------------

/**
 * Works out a return without saving anything: what is coming back, what it refunds, and any items that are not on the
 * receipt ("extras", refunded at the price on the item). Used by a plain return and by an exchange.
 */
function planReturn(db, row, input, config) {
  const lines = Array.isArray(input.lines) ? input.lines : [];
  const extrasIn = Array.isArray(input.extras) ? input.extras : [];
  if (!lines.length && !extrasIn.length) return { error: fail(400, "Enter a quantity to return.") };
  if (lines.length > 100 || extrasIn.length > 50) return { error: fail(400, "Too many lines.") };
  if (row.voided) return { error: fail(409, "This sale was voided, so nothing can be returned from it.") };

  const sale = JSON.parse(row.payload);
  const priorRows = returnsFor(db, [row.id]).get(row.id) || [];
  const prior = priorRows.map((r) => JSON.parse(r.payload));

  // What is being returned, checked against what was sold and not yet returned.
  const wanted = new Map();
  for (const l of lines) {
    const sku = text(l && l.sku, 80);
    const qty = Number(l && l.qty);
    if (!sku || !Number.isFinite(qty) || qty <= 0) return { error: fail(400, "Each return line needs an item and a quantity above 0.") };
    wanted.set(sku, r3((wanted.get(sku) || 0) + qty));
  }
  const picks = [];
  for (const [sku, qty] of wanted) {
    const items = sale.items.filter((i) => i.sku === sku);
    if (!items.length) return { error: fail(400, `Item ${sku} is not on ${row.number}.`) };
    const line = items[0];
    const sold = r3(items.reduce((a, i) => a + i.qty, 0));
    const left = r3(sold - returnedQty(prior, sku));
    if (!line.unit && !Number.isInteger(qty)) return { error: fail(400, `${line.name}: enter a whole number of units.`) };
    if (r3(qty) !== qty) return { error: fail(400, `${line.name}: at most 3 decimals.`) };
    if (qty > left + 1e-9) return { error: fail(409, left > 0 ? `${line.name}: only ${left} can still be returned.` : `${line.name} has already been returned.`) };
    picks.push({ line, qty });
  }

  // Items that are not on this receipt (bought another time, or the receipt is lost): they must be real items, and they go back into stock.
  const extras = [];
  for (const x of extrasIn) {
    const sku = text(x && x.sku, 80);
    const qty = Number(x && x.qty);
    const p = sku ? db.prepare("SELECT * FROM products WHERE sku = ? AND active = 1").get(sku) : null;
    if (!p) return { error: fail(400, `Item ${sku || "(blank)"} was not found, so it cannot be added to the return.`) };
    if (!Number.isFinite(qty) || qty <= 0) return { error: fail(400, `${p.name}: enter a quantity above 0.`) };
    if (!p.unit && !Number.isInteger(qty)) return { error: fail(400, `${p.name}: enter a whole number of units.`) };
    if (r3(qty) !== qty) return { error: fail(400, `${p.name}: at most 3 decimals.`) };
    const priceIn = x.price === undefined || x.price === null || x.price === "" ? p.price_cents / 100 : Number(x.price);
    if (!Number.isFinite(priceIn) || priceIn < 0) return { error: fail(400, `${p.name}: the price must be 0 or more.`) };
    extras.push({ sku: p.sku, name: p.name, price: r2(priceIn), qty, exempt: Boolean(p.tax_exempt), taxClass: p.tax_class || (p.tax_exempt ? "exempt" : "standard"), cost: r2((p.cost_cents || 0) / 100), cat: p.category || "" });
  }

  const ref = refundFor(sale, prior, picks, config, extras);
  return { plan: { sale, prior, picks, extras, ref } };
}

/** Saves a planned return (inside the caller's transaction). pay overrides how the refund is paid out. */
function commitReturn(db, row, plan, { ctx, reg, reason = "", clientRef = "", refundTo = "", pay = null, exchangeFor = "" }) {
  const { sale, picks, extras, ref } = plan;
  const number = nextDocumentNumber(db, reg.id, "return", "R");
  const ts = nowIso();
  const by = (ctx && ctx.actor) || "Manager";
  const ret = {
    id: number,
    at: ts,
    by,
    reason,
    lines: picks.map((p) => ({ sku: p.line.sku, name: p.line.name, price: p.line.price, qty: p.qty, exempt: tax.lineClass(p.line) === "exempt", taxClass: tax.lineClass(p.line) }))
      .concat(extras.map((x) => ({ sku: x.sku, name: x.name, price: x.price, qty: x.qty, exempt: tax.lineClass(x) === "exempt", taxClass: tax.lineClass(x), extra: true }))),
    exVat: ref.exVat,
    vat: ref.vat,
    refund: ref.refund,
    pay: pay || splitRefund(sale.payments, ref.refund),
    register: reg.code,
    receiptNo: row.number
  };
  if (exchangeFor) ret.exchangeFor = exchangeFor;

  // "Keep the refund as store credit": the money stays in the shop and goes on the customer's account instead.
  const toCredit = refundTo === "credit";
  if (toCredit && !pay) {
    if (!row.customer_id) return fail(400, "Store credit needs a named customer on the sale. Pick the customer on the sale, or refund the money instead.");
    ret.pay = [{ method: "Account", amount: ref.refund }];
  }

  const info = db.prepare(`
    INSERT INTO returns (number, sale_id, register_id, staff_id, staff_name, reason, total_cents, ex_vat_cents, vat_cents, payload, client_ref, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(number, row.id, reg.id, (ctx && ctx.staffId) || null, by, reason, toCents(ref.refund), toCents(ref.exVat), toCents(ref.vat),
    JSON.stringify(ret), clientRef || null, ts, ts);
  const retId = Number(info.lastInsertRowid);

  const lineRow = db.prepare("SELECT id FROM sale_lines WHERE sale_id = ? AND sku = ? ORDER BY id LIMIT 1");
  const insLine = db.prepare("INSERT INTO return_lines (return_id, sale_line_id, sku, name, qty, unit_price_cents, exempt, tax_class, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  ret.lines.forEach((l) => {
    const sl = l.extra ? null : lineRow.get(row.id, l.sku);
    insLine.run(retId, sl ? sl.id : null, l.sku, l.name, l.qty, toCents(l.price), l.exempt ? 1 : 0, tax.lineClass(l), ts);
  });
  const insPay = db.prepare("INSERT INTO return_payments (return_id, method, amount_cents, created_at) VALUES (?, ?, ?, ?)");
  ret.pay.forEach((p) => insPay.run(retId, p.method, toCents(p.amount), ts));
  // Anything refunded to the account (an account sale coming back, or money kept as store credit) lowers what the customer owes.
  ret.pay.filter((p) => p.method === "Account" && p.amount > 0).forEach((p) => {
    if (!row.customer_id) return;
    accounts.postEntry(db, { customerId: row.customer_id, kind: toCredit ? "credit" : "return", amountCents: -toCents(p.amount), saleNumber: row.number, returnNumber: number, ts }, ctx, reg);
  });

  const stock = new Map();
  ret.lines.forEach((l) => stock.set(l.sku, r3((stock.get(l.sku) || 0) + l.qty)));
  const updated = putBack(db, stock, ts);
  addAudit(db, { staffId: (ctx && ctx.staffId) || null, staffName: by, registerId: reg.id, action: exchangeFor ? "exchange" : "return", tableName: "returns", recordId: number,
    detail: { receipt: row.number, refund_cents: toCents(ref.refund), reason, extras: extras.length || undefined, exchange_for: exchangeFor || undefined } });
  return { ok: true, ret, updated };
}

function createReturn(db, receiptNo, input, ctx) {
  if (!input || typeof input !== "object") return fail(400, "Send the return as JSON.");
  const reason = text(input.reason, 200);
  const clientRef = text(input.clientRef, 64);
  const config = tax.configFromSettings(getSettings(db));

  return transaction(db, () => {
    const row = db.prepare("SELECT * FROM sales WHERE number = ?").get(String(receiptNo));
    if (!row) return fail(404, "That sale was not found.");

    if (clientRef) {
      const dup = db.prepare("SELECT * FROM returns WHERE client_ref = ?").get(clientRef);
      if (dup) {
        const rets = returnsFor(db, [row.id]).get(row.id) || [];
        return { ok: true, status: 200, duplicate: true, value: { sale: saleOut(row, rets), return: JSON.parse(dup.payload), updated: [] } };
      }
    }
    const planned = planReturn(db, row, input, config);
    if (planned.error) return planned.error;
    const reg = resolveRegister(db, ctx && ctx.register);
    const done = commitReturn(db, row, planned.plan, { ctx, reg, reason, clientRef, refundTo: input.refundTo });
    if (done.ok === false) return done;
    const all = returnsFor(db, [row.id]).get(row.id) || [];
    return { ok: true, status: 201, value: { sale: saleOut(row, all), return: done.ret, updated: done.updated } };
  });
}

// ---- void -------------------------------------------------------------------

function voidSale(db, receiptNo, reasonIn, ctx) {
  const reason = text(reasonIn, 200);
  return transaction(db, () => {
    const row = db.prepare("SELECT * FROM sales WHERE number = ?").get(String(receiptNo));
    if (!row) return fail(404, "That sale was not found.");
    if (row.voided) return fail(409, "That sale is already voided.");
    const rets = returnsFor(db, [row.id]).get(row.id) || [];
    if (rets.length) return fail(409, "This sale already has returns, so it can't be voided.");

    const sale = JSON.parse(row.payload);
    if (sale.exchangeFrom) return fail(409, `This sale was an exchange for ${sale.exchangeFrom}, so it can't be voided. Use Return on it instead.`);
    const reg = resolveRegister(db, ctx && ctx.register);
    const ts = nowIso();
    const by = (ctx && ctx.actor) || "Manager";
    const back = new Map();
    sale.items.forEach((i) => back.set(i.sku, r3((back.get(i.sku) || 0) + i.qty)));
    const updated = putBack(db, back, ts);

    db.prepare("UPDATE sales SET voided = 1, void_reason = ?, voided_by = ?, voided_at = ?, void_register = ?, updated_at = ? WHERE id = ?")
      .run(reason, by, ts, reg.code, ts, row.id);
    // A voided account sale comes off the customer's account.
    const onAccount = (sale.payments || []).filter((p) => p.method === "Account").reduce((a, p) => a + toCents(p.amount), 0);
    if (onAccount > 0 && row.customer_id) {
      accounts.postEntry(db, { customerId: row.customer_id, kind: "void", amountCents: -onAccount, saleNumber: row.number, note: reason, ts }, ctx, reg);
    }
    addAudit(db, { staffId: (ctx && ctx.staffId) || null, staffName: by, registerId: reg.id, action: "void", tableName: "sales", recordId: row.number,
      detail: { total_cents: row.total_cents, reason } });
    return { ok: true, status: 200, value: { sale: saleOut(db.prepare("SELECT * FROM sales WHERE id = ?").get(row.id), []), updated } };
  });
}

module.exports = { createReturn, voidSale, refundFor, splitRefund, returnedQty, planReturn, commitReturn };
