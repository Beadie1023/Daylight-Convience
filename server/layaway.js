/**
 * Layaway: a customer pays a deposit, the items are set aside, and the rest is paid
 * off over time. When it is paid in full it becomes a sale and the items are handed over.
 *
 * - Creating a layaway takes the first payment and sets the items aside (stock goes down
 *   now, the same rule as a sale, so two registers cannot promise the same last item).
 * - The shop's rules come from settings: smallest deposit (% of the total), how many days
 *   items are held, and the % of what was paid that is kept as a fee on cancelling.
 * - Every payment, and a cancellation and its refund, is a new record. Nothing is deleted.
 * - Completing turns the layaway into a sale (tender "Layaway"). Its payments are marked as
 *   taken earlier, so they count on the day they were really paid and are not counted again.
 * - A cancellation refunds what was paid, less the fee, back the way it was paid, and puts
 *   the items back in stock.
 * - Everything is all-or-nothing, can be sent twice safely (clientRef), and is audited.
 */

const { nowIso, addAudit, nextDocumentNumber, resolveRegister } = require("./db");
const { getSettings } = require("./settings");
const { findCustomerRow } = require("./catalog");
const sales = require("./sales");
const { splitRefund } = require("./returns");
const tax = require("./tax");

const { r2, r3, toCents, toDollars } = tax;

function fail(status, error, extra) {
  return { ok: false, status, error, ...(extra || {}) };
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

// Dates are the shop's local calendar days, as on the till.
function localDate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function addDays(n) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return localDate(d);
}

// The smallest deposit, in cents. Same rule as the till: the percentage of the total, rounded up to the cent.
function minDepositCents(totalCents, pct) {
  return Math.max(0, Math.ceil(Math.round(totalCents * pct * 1e6) / 1e8 - 1e-9)) + 0; // "+ 0" turns -0 into 0
}

// ---- reading ------------------------------------------------------------

function loadParts(db, ids) {
  const payments = new Map();
  const cancels = new Map();
  if (!ids.length) return { payments, cancels };
  const marks = ids.map(() => "?").join(",");
  db.prepare(`SELECT lp.*, r.code AS register_code FROM layaway_payments lp JOIN registers r ON r.id = lp.register_id WHERE lp.layaway_id IN (${marks}) ORDER BY lp.id`)
    .all(...ids).forEach((p) => {
      if (!payments.has(p.layaway_id)) payments.set(p.layaway_id, []);
      payments.get(p.layaway_id).push(p);
    });
  const cRows = db.prepare(`SELECT c.*, r.code AS register_code FROM layaway_cancels c JOIN registers r ON r.id = c.register_id WHERE c.layaway_id IN (${marks})`).all(...ids);
  for (const c of cRows) {
    c.pay = db.prepare("SELECT method, amount_cents FROM layaway_cancel_payments WHERE cancel_id = ? ORDER BY id").all(c.id);
    cancels.set(c.layaway_id, c);
  }
  return { payments, cancels };
}

// The layaway in the shape the till already uses.
function layawayOut(row, pays = [], cancel = null) {
  const l = JSON.parse(row.payload);
  l.no = row.number;
  l.status = row.status;
  l.due = row.due || l.due;
  l.version = row.version;
  l.payments = pays.map((p) => {
    const o = { at: p.created_at, by: p.staff_name || "", method: p.method, amount: toDollars(p.amount_cents), register: p.register_code };
    if (p.tendered_cents !== null && p.tendered_cents !== undefined) { o.tendered = toDollars(p.tendered_cents); o.change = toDollars(p.change_cents || 0); }
    return o;
  });
  if (row.sale_number) l.saleReceipt = row.sale_number;
  if (row.completed_at) l.completedAt = row.completed_at;
  if (cancel) {
    l.cancel = {
      at: cancel.created_at,
      by: cancel.staff_name || "",
      fee: toDollars(cancel.fee_cents),
      refund: toDollars(cancel.refund_cents),
      reason: cancel.reason || "",
      pay: cancel.pay.map((p) => ({ method: p.method, amount: toDollars(p.amount_cents) })),
      register: cancel.register_code
    };
  }
  return l;
}

function oneOut(db, row) {
  const { payments, cancels } = loadParts(db, [row.id]);
  return layawayOut(row, payments.get(row.id) || [], cancels.get(row.id) || null);
}

function listLayaways(db) {
  const rows = db.prepare("SELECT * FROM layaways ORDER BY id DESC LIMIT 3000").all().reverse();
  const { payments, cancels } = loadParts(db, rows.map((r) => r.id));
  return rows.map((r) => layawayOut(r, payments.get(r.id) || [], cancels.get(r.id) || null));
}

// ---- creating -----------------------------------------------------------

function cashPart(method, amountC, tenderedIn) {
  if (method === "Cash") {
    const tenderedC = toCents(tenderedIn === undefined || tenderedIn === null || tenderedIn === "" ? amountC / 100 : tenderedIn);
    if (!Number.isFinite(tenderedC) || tenderedC < amountC) return { error: "Cash received is less than the payment." };
    return { tenderedC, changeC: tenderedC - amountC };
  }
  return { tenderedC: null, changeC: null };
}

function createLayaway(db, input, ctx) {
  if (!input || typeof input !== "object") return fail(400, "Send the layaway as JSON.");
  const linesError = sales.checkLines(input.items);
  if (linesError) return fail(400, linesError);
  const who = text(input.who, 200);
  const phone = text(input.phone, 60);
  if (!who) return fail(400, "Customer name is required.");
  if (!phone) return fail(400, "Phone number is required.");
  if (!["Cash", "Card"].includes(input.method)) return fail(400, "The deposit must be paid by Cash or Card.");
  const discountIn = Number(input.discount == null || input.discount === "" ? 0 : input.discount);
  if (!Number.isFinite(discountIn) || discountIn < 0) return fail(400, "Discount must be 0 or more.");
  const clientRef = text(input.clientRef, 64);

  const settings = getSettings(db);
  const config = tax.configFromSettings(settings);

  return transaction(db, () => {
    if (clientRef) {
      const dup = db.prepare("SELECT * FROM layaways WHERE client_ref = ?").get(clientRef);
      if (dup) return { ok: true, status: 200, duplicate: true, value: { layaway: oneOut(db, dup), updated: [] } };
    }

    const prep = sales.prepareLines(db, input.items);
    if (prep.error) return prep.error;
    const { lines, products, need } = prep;
    const totals = tax.computeSale(lines, discountIn, config);
    const totalC = toCents(totals.total);

    if (input.clientTotal !== undefined && input.clientTotal !== null && toCents(Number(input.clientTotal)) !== totalC) {
      return fail(409, `The total on this register ($${Number(input.clientTotal).toFixed(2)}) is different from the server's ($${(totalC / 100).toFixed(2)}). Nothing was saved. Reload the page and try again.`, { serverTotal: totals.total });
    }
    const discErr = sales.discountError(ctx, totals, settings);
    if (discErr) return discErr;

    // The deposit
    const depC = toCents(Number(input.deposit));
    if (!Number.isFinite(depC) || depC < 1) return fail(400, "Enter the deposit amount.");
    const minC = minDepositCents(totalC, settings.layawayDepositPct);
    if (depC < minC) return fail(400, `The minimum deposit is $${(minC / 100).toFixed(2)}.`);
    if (depC >= totalC) return fail(400, "That pays the whole amount. Use the normal Cash or Card payment instead.");
    const cash = cashPart(input.method, depC, input.cashIn);
    if (cash.error) return fail(400, cash.error);

    const plan = sales.planStock(products, need, settings);
    if (plan.error) return plan.error;

    const days = Math.min(365, Math.max(1, Math.floor(Number(input.days) || settings.layawayTermDays)));
    const reg = resolveRegister(db, ctx && ctx.register);
    const number = nextDocumentNumber(db, reg.id, "layaway", "L");
    const ts = nowIso();
    const by = (ctx && ctx.actor) || "Counter";
    const staffId = (ctx && ctx.staffId) || null;

    const customerId = text(input.customerId, 60) || "c1";
    const cust = customerId === "c1" ? null : findCustomerRow(db, customerId);
    const payload = {
      no: number,
      at: ts,
      by,
      customerId: cust ? customerId : "",
      who,
      phone,
      bin: cust ? (cust.tax_id || "") : "",
      items: lines,
      subtotal: totals.subtotal,
      vat: totals.vat,
      discount: totals.discount,
      total: totals.total,
      notes: text(input.notes, 500),
      store: input.store && typeof input.store === "object" ? input.store : {},
      register: reg.code
    };
    const due = addDays(days);
    const info = db.prepare(`
      INSERT INTO layaways (number, register_id, staff_id, staff_name, customer_id, status, total_cents, paid_cents, payload, due, client_ref, version, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(number, reg.id, staffId, by, cust ? cust.id : null, totalC, depC, JSON.stringify(payload), due, clientRef || null, ts, ts);
    const id = Number(info.lastInsertRowid);
    db.prepare(`
      INSERT INTO layaway_payments (layaway_id, register_id, staff_id, staff_name, method, amount_cents, tendered_cents, change_cents, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, reg.id, staffId, by, input.method, depC, cash.tenderedC, cash.changeC, ts);

    const updated = sales.applyStock(db, products, plan.newStock, ts);
    addAudit(db, { staffId, staffName: by, registerId: reg.id, action: "layaway created", tableName: "layaways", recordId: number,
      detail: { who, total_cents: totalC, deposit_cents: depC } });
    return { ok: true, status: 201, value: { layaway: oneOut(db, db.prepare("SELECT * FROM layaways WHERE id = ?").get(id)), updated } };
  });
}

// ---- paying -------------------------------------------------------------

function addPayment(db, number, input, ctx) {
  if (!input || typeof input !== "object") return fail(400, "Send the payment as JSON.");
  if (!["Cash", "Card"].includes(input.method)) return fail(400, "Pay by Cash or Card.");
  const amountC = toCents(Number(input.amount));
  if (!Number.isFinite(amountC) || amountC < 1) return fail(400, "Enter an amount above 0.");
  const clientRef = text(input.clientRef, 64);
  return transaction(db, () => {
    const row = db.prepare("SELECT * FROM layaways WHERE number = ?").get(String(number));
    if (!row) return fail(404, "That layaway was not found.");
    if (clientRef) {
      const dup = db.prepare("SELECT id FROM layaway_payments WHERE client_ref = ?").get(clientRef);
      if (dup) return { ok: true, status: 200, duplicate: true, value: { layaway: oneOut(db, row) } };
    }
    if (row.status !== "open") return fail(409, `That layaway is ${row.status}.`);
    const balanceC = row.total_cents - row.paid_cents;
    if (amountC > balanceC) return fail(400, `Enter an amount up to $${(balanceC / 100).toFixed(2)}.`);
    const cash = cashPart(input.method, amountC, input.cashIn);
    if (cash.error) return fail(400, cash.error);

    const reg = resolveRegister(db, ctx && ctx.register);
    const ts = nowIso();
    const by = (ctx && ctx.actor) || "Counter";
    const staffId = (ctx && ctx.staffId) || null;
    db.prepare(`
      INSERT INTO layaway_payments (layaway_id, register_id, staff_id, staff_name, method, amount_cents, tendered_cents, change_cents, client_ref, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.id, reg.id, staffId, by, input.method, amountC, cash.tenderedC, cash.changeC, clientRef || null, ts);
    db.prepare("UPDATE layaways SET paid_cents = paid_cents + ?, version = version + 1, updated_at = ? WHERE id = ?").run(amountC, ts, row.id);
    addAudit(db, { staffId, staffName: by, registerId: reg.id, action: "layaway payment", tableName: "layaways", recordId: row.number,
      detail: { amount_cents: amountC, method: input.method } });
    return { ok: true, status: 201, value: { layaway: oneOut(db, db.prepare("SELECT * FROM layaways WHERE id = ?").get(row.id)) } };
  });
}

// ---- completing ---------------------------------------------------------

function completeLayaway(db, number, input, ctx) {
  const config = tax.configFromSettings(getSettings(db));
  return transaction(db, () => {
    const row = db.prepare("SELECT * FROM layaways WHERE number = ?").get(String(number));
    if (!row) return fail(404, "That layaway was not found.");
    if (row.status === "completed" && row.sale_number) {
      const saleRow = db.prepare("SELECT * FROM sales WHERE number = ?").get(row.sale_number);
      return { ok: true, status: 200, duplicate: true, value: { layaway: oneOut(db, row), sale: sales.saleWithReturns(db, saleRow) } };
    }
    if (row.status !== "open") return fail(409, `That layaway is ${row.status}.`);
    if (row.paid_cents < row.total_cents) return fail(409, `There is still $${((row.total_cents - row.paid_cents) / 100).toFixed(2)} to pay.`);

    const p = JSON.parse(row.payload);
    const { payments } = loadParts(db, [row.id]);
    const pays = payments.get(row.id) || [];
    const reg = resolveRegister(db, ctx && ctx.register);
    const receipt = nextDocumentNumber(db, reg.id, "sale");
    const ts = nowIso();
    const by = (ctx && ctx.actor) || "Counter";
    const staffId = (ctx && ctx.staffId) || null;
    const cust = p.customerId ? findCustomerRow(db, p.customerId) : null;

    const sale = {
      receiptNo: receipt,
      at: ts,
      cashier: by,
      customerName: p.who,
      customerId: p.customerId || "c1",
      bin: p.bin || "",
      items: p.items,
      subtotal: p.subtotal,
      vat: p.vat,
      discount: p.discount,
      total: p.total,
      tender: "Layaway",
      payments: pays.map((x) => ({ method: x.method, amount: toDollars(x.amount_cents), earlier: true, ref: row.number, at: x.created_at })),
      tendered: p.total,
      change: 0,
      layawayNo: row.number,
      store: input && input.store && typeof input.store === "object" ? input.store : (p.store || {}),
      register: reg.code
    };
    const info = db.prepare(`
      INSERT INTO sales (number, register_id, staff_id, staff_name, customer_id, customer_ref, customer_name, customer_tax_id,
        subtotal_cents, tax_cents, discount_cents, total_cents, tender, voided, at, payload, held_name, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Layaway', 0, ?, ?, '', ?, ?)
    `).run(receipt, reg.id, staffId, by, cust ? cust.id : null, sale.customerId, p.who, sale.bin,
      toCents(p.subtotal), toCents(p.vat), toCents(p.discount), row.total_cents, ts, JSON.stringify(sale), ts, ts);
    const saleId = Number(info.lastInsertRowid);

    const amounts = p.items.map((l) => tax.lineAmounts(l, config));
    const insLine = db.prepare(`
      INSERT INTO sale_lines (sale_id, product_id, sku, name, qty, unit_price_cents, line_total_cents, tax_cents, discount_cents, exempt, tax_class, list_price_cents, cost_cents, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
    `);
    p.items.forEach((l, i) => {
      const prod = db.prepare("SELECT id FROM products WHERE sku = ?").get(l.sku);
      insLine.run(saleId, prod ? prod.id : null, l.sku, l.name, l.qty, toCents(l.price), toCents(amounts[i].exVat), toCents(amounts[i].vat),
        tax.lineClass(l) === "exempt" ? 1 : 0, tax.lineClass(l), l.listPrice === undefined ? null : toCents(l.listPrice), l.cost === undefined ? null : toCents(l.cost), ts);
    });
    const insPay = db.prepare("INSERT INTO payments (sale_id, register_id, staff_id, method, amount_cents, earlier, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)");
    pays.forEach((x) => insPay.run(saleId, x.register_id, x.staff_id, x.method, x.amount_cents, x.created_at));

    db.prepare("UPDATE layaways SET status = 'completed', sale_number = ?, completed_at = ?, version = version + 1, updated_at = ? WHERE id = ?").run(receipt, ts, ts, row.id);
    addAudit(db, { staffId, staffName: by, registerId: reg.id, action: "layaway completed", tableName: "layaways", recordId: row.number, detail: { receipt } });
    return { ok: true, status: 201, value: { layaway: oneOut(db, db.prepare("SELECT * FROM layaways WHERE id = ?").get(row.id)), sale: { ...sale, voided: false } } };
  });
}

// ---- cancelling and extending (managers) -----------------------------------

function cancelLayaway(db, number, input, ctx) {
  if (!input || typeof input !== "object") return fail(400, "Send the cancellation as JSON.");
  const reason = text(input.reason, 200);
  const settings = getSettings(db);
  return transaction(db, () => {
    const row = db.prepare("SELECT * FROM layaways WHERE number = ?").get(String(number));
    if (!row) return fail(404, "That layaway was not found.");
    if (row.status !== "open") return fail(409, `That layaway is ${row.status}.`);
    const paid = toDollars(row.paid_cents);
    const defaultFee = r2(paid * settings.layawayCancelFeePct / 100);
    const feeIn = input.fee === undefined || input.fee === null || input.fee === "" ? defaultFee : Number(input.fee);
    if (!Number.isFinite(feeIn)) return fail(400, "The fee must be a number.");
    const fee = Math.min(paid, Math.max(0, r2(feeIn)));
    const refund = r2(paid - fee);

    const { payments } = loadParts(db, [row.id]);
    const pays = (payments.get(row.id) || []).map((x) => ({ method: x.method, amount: toDollars(x.amount_cents) }));
    const pay = refund > 0 ? splitRefund(pays, refund) : [];

    const reg = resolveRegister(db, ctx && ctx.register);
    const ts = nowIso();
    const by = (ctx && ctx.actor) || "Manager";
    const info = db.prepare("INSERT INTO layaway_cancels (layaway_id, register_id, staff_name, fee_cents, refund_cents, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(row.id, reg.id, by, toCents(fee), toCents(refund), reason, ts);
    const cancelId = Number(info.lastInsertRowid);
    const insPay = db.prepare("INSERT INTO layaway_cancel_payments (cancel_id, method, amount_cents, created_at) VALUES (?, ?, ?, ?)");
    pay.forEach((x) => insPay.run(cancelId, x.method, toCents(x.amount), ts));

    // The items go back into stock, the same as the till does.
    const p = JSON.parse(row.payload);
    const back = new Map();
    p.items.forEach((i) => back.set(i.sku, r3((back.get(i.sku) || 0) + i.qty)));
    const updated = [];
    for (const [sku, qty] of back) {
      const prod = db.prepare("SELECT * FROM products WHERE sku = ?").get(sku);
      if (!prod || prod.no_track) continue;
      db.prepare("UPDATE products SET stock = ?, version = version + 1, updated_at = ? WHERE id = ?").run(r3(prod.stock + qty), ts, prod.id);
      const now = db.prepare("SELECT sku, stock, version FROM products WHERE id = ?").get(prod.id);
      updated.push({ sku: now.sku, stock: now.stock, version: now.version });
    }
    db.prepare("UPDATE layaways SET status = 'cancelled', version = version + 1, updated_at = ? WHERE id = ?").run(ts, row.id);
    addAudit(db, { staffId: (ctx && ctx.staffId) || null, staffName: by, registerId: reg.id, action: "layaway cancelled", tableName: "layaways", recordId: row.number,
      detail: { paid_cents: row.paid_cents, fee_cents: toCents(fee), refund_cents: toCents(refund), reason } });
    return { ok: true, status: 200, value: { layaway: oneOut(db, db.prepare("SELECT * FROM layaways WHERE id = ?").get(row.id)), updated } };
  });
}

function extendLayaway(db, number, daysIn, ctx) {
  const days = Math.floor(Number(daysIn));
  if (!(days > 0 && days <= 365)) return fail(400, "Extend by 1 to 365 days.");
  return transaction(db, () => {
    const row = db.prepare("SELECT * FROM layaways WHERE number = ?").get(String(number));
    if (!row) return fail(404, "That layaway was not found.");
    if (row.status !== "open") return fail(409, `That layaway is ${row.status}.`);
    const due = addDays(days);
    db.prepare("UPDATE layaways SET due = ?, version = version + 1, updated_at = ? WHERE id = ?").run(due, nowIso(), row.id);
    addAudit(db, { staffId: (ctx && ctx.staffId) || null, staffName: (ctx && ctx.actor) || null, action: "layaway extended", tableName: "layaways", recordId: row.number, detail: { due } });
    return { ok: true, status: 200, value: { layaway: oneOut(db, db.prepare("SELECT * FROM layaways WHERE id = ?").get(row.id)) } };
  });
}

module.exports = { listLayaways, createLayaway, addPayment, completeLayaway, cancelLayaway, extendLayaway, minDepositCents, localDate };
