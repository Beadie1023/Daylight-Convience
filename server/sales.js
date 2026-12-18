/**
 * Checkout. The server is the only place that takes a sale.
 *
 * A sale is saved in ONE database transaction: the sale, its lines and payments,
 * the stock reduction, the next receipt number, and (if the sale came from a quote)
 * the quote being marked sold. All of it is saved, or none of it is.
 *
 * The register sends what the cashier rang up. The server then:
 *   - looks up every item itself (stock, cost, tax status come from the database)
 *   - works out the totals itself with the tax engine (tax.js), and refuses the sale
 *     if the total on the register's screen is different from the server's total
 *   - builds the payment lines itself (cash change, card, split)
 *   - refuses the sale if there is not enough stock (unless the shop allows selling
 *     past zero), so two registers can never both sell the last item
 *   - takes the receipt number from that register's own counter
 * Sending the same sale twice (same clientRef) saves it once.
 */

const { nowIso, addAudit, nextDocumentNumber, resolveRegister } = require("./db");
const { getSettings } = require("./settings");
const { findCustomerRow } = require("./catalog");
const tax = require("./tax");
const accounts = require("./accounts");

const { r2, r3, toCents, toDollars } = tax;
const MAX_LINES = 300;
// Account = put on the customer's charge account (or paid from their store credit). Cheque and Transfer need a reference number.
const TENDERS = ["Cash", "Card", "Split", "Cheque", "Transfer", "Account", "Exchange credit"];
const NEEDS_REFERENCE = { Cheque: "the cheque number", Transfer: "the transfer reference" };
const OFFLINE_MAX_DAYS = 14;
const MAX_FREE_RESERVED = 100;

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

function checkLines(items) {
  if (!Array.isArray(items) || !items.length) return "Add items before charging.";
  if (items.length > MAX_LINES) return `Too many lines (the limit is ${MAX_LINES}).`;
  for (const [i, l] of items.entries()) {
    if (!l || typeof l !== "object") return `Line ${i + 1} is not valid.`;
    if (!text(l.sku, 80)) return `Line ${i + 1} has no item number.`;
    const qty = Number(l.qty);
    if (!Number.isFinite(qty) || qty <= 0 || qty > 1e6) return `Line ${i + 1} needs a quantity above 0.`;
    if (r3(qty) !== qty) return `Line ${i + 1}: quantity can have at most 3 decimals.`;
    const price = Number(l.price);
    if (!Number.isFinite(price) || price < 0 || price > 1e7) return `Line ${i + 1} needs a price of 0 or more.`;
  }
  return null;
}

// Returns for a list of sales, grouped by sale, oldest first.
function returnsFor(db, saleIds) {
  const map = new Map();
  if (!saleIds.length) return map;
  const rows = db.prepare(`SELECT * FROM returns WHERE sale_id IN (${saleIds.map(() => "?").join(",")}) ORDER BY id`).all(...saleIds);
  for (const r of rows) {
    if (!map.has(r.sale_id)) map.set(r.sale_id, []);
    map.get(r.sale_id).push(r);
  }
  return map;
}

// What the till prints and reprints, in the shape the till already uses
// (including any returns, and the void details if the sale was voided).
function saleOut(row, returns = []) {
  const s = JSON.parse(row.payload);
  s.receiptNo = row.number;
  s.voided = Boolean(row.voided);
  if (row.voided) {
    s.voidReason = row.void_reason || "";
    s.voidedBy = row.voided_by || "";
    if (row.voided_at) s.voidedAt = row.voided_at;
    if (row.void_register) s.voidRegister = row.void_register;
  }
  if (returns.length) s.returns = returns.map((r) => JSON.parse(r.payload));
  return s;
}

function saleWithReturns(db, row) {
  return saleOut(row, returnsFor(db, [row.id]).get(row.id) || []);
}

function buildPayments(tender, totalC, input) {
  if (tender === "Cash") {
    const tenderedC = toCents(input.tendered);
    if (!Number.isFinite(tenderedC) || tenderedC < totalC) return { error: "Cash tendered is less than the amount due." };
    return { payments: [{ method: "Cash", amountC: totalC, tenderedC, changeC: tenderedC - totalC }] };
  }
  if (tender === "Card") {
    return { payments: [{ method: "Card", amountC: totalC }] };
  }
  if (tender === "Account") {
    return { payments: [{ method: "Account", amountC: totalC }] };
  }
  if (tender === "Cheque" || tender === "Transfer") {
    const reference = text(input.reference, 60);
    if (!reference) return { error: `Enter ${NEEDS_REFERENCE[tender]}.` };
    return { payments: [{ method: tender, amountC: totalC, reference }] };
  }
  const cardC = toCents(input.cardAmount);
  if (!(Number.isFinite(cardC) && cardC > 0 && cardC < totalC)) {
    return { error: "For a split, the card amount must be more than 0 and less than the total." };
  }
  const cashDueC = totalC - cardC;
  const tenderedC = toCents(input.tendered);
  if (!Number.isFinite(tenderedC) || tenderedC < cashDueC) return { error: "Cash tendered is less than the cash due." };
  return {
    payments: [
      { method: "Card", amountC: cardC },
      { method: "Cash", amountC: cashDueC, tenderedC, changeC: tenderedC - cashDueC }
    ]
  };
}

// Look up every item on the server and build the lines: the database decides what each item is,
// costs, and whether it carries tax. Shared by checkout and layaway.
function prepareLines(db, items) {
  const need = new Map();
  const products = new Map();
  for (const l of items) {
    const sku = text(l.sku, 80);
    if (!products.has(sku)) {
      const p = db.prepare("SELECT * FROM products WHERE sku = ? AND active = 1").get(sku);
      if (!p) return { error: fail(409, `Item ${sku} is not on the server, or has been removed.`, { sku }) };
      products.set(sku, p);
    }
    need.set(sku, r3((need.get(sku) || 0) + Number(l.qty)));
  }
  const lines = items.map((l) => {
    const p = products.get(text(l.sku, 80));
    return {
      ...l,
      sku: p.sku,
      name: p.name,
      unit: p.unit || "",
      desc: p.description || "",
      price: Number(l.price),
      qty: Number(l.qty),
      listPrice: toDollars(p.price_cents),
      cost: toDollars(p.cost_cents),
      exempt: Boolean(p.tax_exempt),
      // What the line is charged as. Old rows without a class read as exempt / standard.
      taxClass: p.tax_class || (p.tax_exempt ? "exempt" : "standard")
    };
  });
  return { lines, products, need };
}

// Work out the new stock for what is being taken. Blocks if there is not enough (unless the shop allows
// selling past zero). Returns { newStock } or { error }.
function planStock(products, need, settings) {
  const newStock = {};
  for (const [sku, qty] of need) {
    const p = products.get(sku);
    if (p.no_track) continue;
    if (settings.stockPolicy === "block" && r3(p.stock) < qty) {
      return { error: fail(409, `Not enough stock: ${p.name} has ${r3(p.stock)} on hand, and this sale needs ${qty}.`, { sku, onHand: r3(p.stock) }) };
    }
    newStock[sku] = r3(Math.max(0, p.stock - qty));
  }
  return { newStock };
}

function applyStock(db, products, newStock, ts) {
  const setStock = db.prepare("UPDATE products SET stock = ?, version = version + 1, updated_at = ? WHERE id = ?");
  for (const [sku, stock] of Object.entries(newStock)) setStock.run(stock, ts, products.get(sku).id);
  return Object.keys(newStock).map((sku) => {
    const p = db.prepare("SELECT sku, stock, version FROM products WHERE id = ?").get(products.get(sku).id);
    return { sku: p.sku, stock: p.stock, version: p.version };
  });
}

// A cashier may only take a limited discount without a manager. Returns an error result or null.
function discountError(ctx, totals, settings) {
  if (ctx && ctx.role === "cashier") {
    const gross = r2(totals.lines.reduce((s, l) => s + l.incVat, 0));
    const cap = r2(gross * (settings.cashierDiscountPct / 100));
    if (totals.discount > cap + 0.005) return fail(403, "That discount needs a manager.");
  }
  return null;
}

// Give a register some receipt numbers ahead of time (for selling while it cannot reach the server).
function reserveReceipts(db, count, ctx) {
  const n = Math.floor(Number(count));
  if (!(n >= 1 && n <= 50)) return fail(400, "Ask for 1 to 50 receipt numbers.");
  return transaction(db, () => {
    const reg = resolveRegister(db, ctx && ctx.register);
    const free = db.prepare("SELECT COUNT(*) AS c FROM receipt_reservations WHERE register_id = ? AND used_sale_id IS NULL").get(reg.id).c;
    if (free + n > MAX_FREE_RESERVED) return fail(409, `This register already holds ${free} unused receipt numbers.`, { free });
    const ts = nowIso();
    const ins = db.prepare("INSERT INTO receipt_reservations (number, register_id, reserved_at) VALUES (?, ?, ?)");
    const numbers = [];
    for (let i = 0; i < n; i++) {
      const no = nextDocumentNumber(db, reg.id, "sale");
      ins.run(no, reg.id, ts);
      numbers.push(no);
    }
    return { ok: true, status: 201, value: { numbers, register: reg.code } };
  });
}

function createSale(db, input, ctx) {
  if (!input || typeof input !== "object") return fail(400, "Send the sale as JSON.");
  const linesError = checkLines(input.items);
  if (linesError) return fail(400, linesError);
  if (!TENDERS.includes(input.tender)) return fail(400, "Payment must be Cash, Card, Split, Cheque, Transfer or Account.");
  const exchangeIn = input.exchange && typeof input.exchange === "object" ? input.exchange : null;
  if (exchangeIn && input.offline) return fail(400, "An exchange cannot be taken while the register is offline.");
  if (exchangeIn && input.tender === "Account") return fail(400, "Exchanges can't be charged to an account. Take the balance by cash, card, cheque or transfer.");
  if (input.tender === "Exchange credit" && !exchangeIn) return fail(400, "Exchange credit can only be used on an exchange.");
  if (input.offline && ["Cheque", "Transfer", "Account"].includes(input.tender)) return fail(400, `A ${input.tender.toLowerCase()} sale cannot be taken while the register is offline.`);
  const discountIn = Number(input.discount == null || input.discount === "" ? 0 : input.discount);
  if (!Number.isFinite(discountIn) || discountIn < 0) return fail(400, "Discount must be 0 or more.");
  const clientRef = text(input.clientRef, 64);

  // A sale rung up while the register could not reach the server, sent later. It carries a receipt
  // number the server gave that register earlier and the time the sale really happened.
  let offline = null;
  if (input.offline) {
    const o = input.offline;
    const at = new Date(o && o.at);
    const no = text(o && o.receiptNo, 40);
    if (!no) return fail(400, "An offline sale needs the receipt number the register was given.");
    if (Number.isNaN(at.getTime())) return fail(400, "An offline sale needs the time it was made.");
    const now = Date.now();
    if (at.getTime() > now + 5 * 60 * 1000) return fail(400, "That sale is dated in the future. Check this computer's clock.");
    if (at.getTime() < now - OFFLINE_MAX_DAYS * 24 * 3600 * 1000) return fail(400, `That sale is more than ${OFFLINE_MAX_DAYS} days old. Ask a manager.`);
    offline = { receiptNo: no, at: at.toISOString() };
  }

  const settings = getSettings(db);
  const config = tax.configFromSettings(settings);

  return transaction(db, () => {
    // Same sale sent twice: hand back the one already saved.
    if (clientRef) {
      const dup = db.prepare("SELECT * FROM sales WHERE client_ref = ?").get(clientRef);
      if (dup) return { ok: true, status: 200, value: saleWithReturns(db, dup), duplicate: true };
    }

    const reg = resolveRegister(db, ctx && ctx.register);

    const prep = prepareLines(db, input.items);
    if (prep.error) return prep.error;
    const { lines, products, need } = prep;

    const totals = tax.computeSale(lines, discountIn, config);
    const totalC = toCents(totals.total);

    // An offline sale is already paid and the goods have left, so it is always saved. If the server's
    // total differs from what the register charged, that is recorded for a manager to look at.
    let totalDiffers = null;
    if (input.clientTotal !== undefined && input.clientTotal !== null) {
      const shown = toCents(Number(input.clientTotal));
      if (offline && shown !== totalC) totalDiffers = { charged_cents: shown, server_cents: totalC };
      if (!offline && shown !== totalC) {
        return fail(409, `The total on this register ($${(shown / 100).toFixed(2)}) is different from the server's ($${(totalC / 100).toFixed(2)}). Nothing was charged. Reload the page and try again.`, { serverTotal: totals.total });
      }
    }

    const discErr = offline ? null : discountError(ctx, totals, settings);
    if (discErr) return discErr;

    // An exchange: the items coming back are worked out first, and what they refund is applied to this sale as credit.
    let exch = null;
    if (exchangeIn) {
      const returns = require("./returns");
      const origRow = db.prepare("SELECT * FROM sales WHERE number = ?").get(text(exchangeIn.receiptNo, 60));
      if (!origRow) return fail(404, "The sale being exchanged was not found.");
      const planned = returns.planReturn(db, origRow, exchangeIn, config);
      if (planned.error) return planned.error;
      const refundC = toCents(planned.plan.ref.refund);
      const creditC = Math.min(refundC, totalC);
      exch = { returns, origRow, plan: planned.plan, refundC, creditC };
    }
    const dueC = exch ? totalC - exch.creditC : totalC;
    if (exch && dueC > 0 && input.tender === "Exchange credit") return fail(400, "The exchange credit does not cover this sale. Choose how the rest is paid.");
    const paid = exch && dueC <= 0 ? { payments: [] } : buildPayments(input.tender, dueC, input);
    if (paid.error) return fail(400, paid.error);

    // Offline: the goods are gone, so never refuse for stock (stock bottoms out at 0 and the audit says so).
    const plan = planStock(products, need, offline ? { ...settings, stockPolicy: "allow" } : settings);
    if (plan.error) return plan.error;
    const newStock = plan.newStock;

    // A sale made from a quote marks that quote sold, in the same transaction.
    const quoteNo = text(input.quoteNo, 60);
    let quote = null;
    if (quoteNo) {
      quote = db.prepare("SELECT * FROM quotes WHERE number = ?").get(quoteNo);
      if (!quote || quote.status === "removed") return fail(404, "That quote was not found.");
      if (quote.status !== "open") {
        return fail(409, quote.status === "converted" ? `That quote was already sold on receipt ${quote.receipt_no || ""}.`.trim() : `That quote is already ${quote.status}.`);
      }
    }

    // Customer
    const customerId = text(input.customerId, 60) || "c1";
    const cust = findCustomerRow(db, customerId);
    const customerName = cust ? cust.name : (customerId === "c1" ? "Walk-in" : text(input.customerName, 200) || "Walk-in");
    const bin = text(input.bin, 40);

    // Charge account: the customer must be a real customer, and the sale must fit their limit (or their store credit).
    // The check runs inside this transaction, so two registers cannot both pass the same limit.
    if (input.tender === "Account") {
      const over = accounts.chargeError(db, cust, totalC);
      if (over) return over;
    }
    const level = accounts.priceLevelFor(accounts.getPriceLevels(db), cust);

    let number, resv = null;
    if (offline) {
      resv = db.prepare("SELECT * FROM receipt_reservations WHERE number = ?").get(offline.receiptNo);
      if (!resv || resv.register_id !== reg.id) return fail(409, `Receipt number ${offline.receiptNo} was not given to this register.`);
      if (resv.used_sale_id) return fail(409, `Receipt number ${offline.receiptNo} was already used.`);
      number = offline.receiptNo;
    } else {
      number = nextDocumentNumber(db, reg.id, "sale");
    }
    const ts = offline ? offline.at : nowIso();
    const cashier = (ctx && ctx.actor) || "Counter";
    const staffId = (ctx && ctx.staffId) || null;

    const payments = paid.payments.map((p) => {
      const out = { method: p.method, amount: toDollars(p.amountC) };
      if (p.tenderedC !== undefined) { out.tendered = toDollars(p.tenderedC); out.change = toDollars(p.changeC); }
      if (p.reference) out.reference = p.reference;
      return out;
    });
    if (exch) payments.unshift({ method: "Exchange credit", amount: toDollars(exch.creditC), earlier: true, ref: exch.origRow.number });
    const sale = {
      receiptNo: number,
      at: ts,
      cashier,
      customerName,
      heldName: text(input.heldName, 80),
      customerId,
      bin,
      items: lines,
      subtotal: totals.subtotal,
      vat: totals.vat,
      discount: totals.discount,
      total: totals.total,
      tender: exch && dueC <= 0 ? "Exchange credit" : input.tender,
      payments,
      tendered: r2(payments.reduce((a, p) => a + (p.tendered ?? p.amount), 0)),
      change: r2(payments.reduce((a, p) => a + (p.change || 0), 0)),
      store: input.store && typeof input.store === "object" ? input.store : {},
      register: reg.code
    };
    if (quoteNo) sale.quoteNo = quoteNo;
    if (offline) sale.offline = true;
    if (level) sale.priceLevel = level.name;
    if (input.tender === "Account" && cust) sale.account = { customer: accounts.customerKey(cust), termsDays: cust.terms_days };

    const info = db.prepare(`
      INSERT INTO sales (number, register_id, staff_id, staff_name, customer_id, customer_ref, customer_name, customer_tax_id,
        subtotal_cents, tax_cents, discount_cents, total_cents, tender, voided, at, payload, client_ref, held_name, quote_number,
        created_at, updated_at, offline)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(number, reg.id, staffId, cashier, cust ? cust.id : null, customerId, customerName, bin,
      toCents(totals.subtotal), toCents(totals.vat), toCents(totals.discount), totalC, input.tender, ts,
      JSON.stringify(sale), clientRef || null, sale.heldName, quoteNo || null, ts, ts, offline ? 1 : 0);
    const saleId = Number(info.lastInsertRowid);
    if (resv) db.prepare("UPDATE receipt_reservations SET used_sale_id = ?, used_at = ? WHERE id = ?").run(saleId, nowIso(), resv.id);

    const insLine = db.prepare(`
      INSERT INTO sale_lines (sale_id, product_id, sku, name, qty, unit_price_cents, line_total_cents, tax_cents, discount_cents,
        exempt, tax_class, list_price_cents, cost_cents, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
    `);
    lines.forEach((l, i) => {
      const p = products.get(l.sku);
      insLine.run(saleId, p.id, l.sku, l.name, l.qty, toCents(l.price), toCents(totals.lines[i].exVat), toCents(totals.lines[i].vat),
        l.taxClass === "exempt" ? 1 : 0, l.taxClass, p.price_cents, p.cost_cents, ts);
    });

    const insPay = db.prepare(`
      INSERT INTO payments (sale_id, register_id, staff_id, method, amount_cents, tendered_cents, change_cents, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    paid.payments.forEach((p) => insPay.run(saleId, reg.id, staffId, p.method, p.amountC, p.tenderedC ?? null, p.changeC ?? null, ts));
    // The credit from the returned items is not money taken today: it is flagged "earlier" so the day's totals and the drawer do not count it.
    if (exch && exch.creditC > 0) db.prepare("INSERT INTO payments (sale_id, register_id, staff_id, method, amount_cents, earlier, created_at) VALUES (?, ?, ?, 'Exchange credit', ?, 1, ?)").run(saleId, reg.id, staffId, exch.creditC, ts);

    // The charge goes on the customer's ledger in this same transaction. (Store credit is used first, because the balance simply goes up.)
    if (input.tender === "Account") {
      const posted = accounts.postEntry(db, { customerId: cust.id, kind: "charge", amountCents: totalC, saleNumber: number, ts }, ctx, reg);
      sale.account.entry = posted.number;
      sale.account.balanceAfter = toDollars(accounts.balanceCents(db, cust.id));
      sale.account.due = accounts.dueDay(ts, cust.terms_days);
      db.prepare("UPDATE sales SET payload = ? WHERE id = ?").run(JSON.stringify(sale), saleId);
    }

    // Tell the register the new stock and version of what it just sold, so its screen is current.
    const updated = applyStock(db, products, newStock, ts);

    // The return half of the exchange is saved in this same step, so one cannot exist without the other.
    let exchangeOut = null;
    if (exch) {
      const leftoverC = exch.refundC - exch.creditC;
      const pay = [{ method: "Exchange credit", amount: toDollars(exch.creditC) }].concat(leftoverC > 0 ? exch.returns.splitRefund(exch.plan.sale.payments, toDollars(leftoverC)) : []);
      const done = exch.returns.commitReturn(db, exch.origRow, exch.plan, { ctx, reg, reason: text(exchangeIn.reason, 200), pay, exchangeFor: number });
      if (done.ok === false) return done;
      sale.exchangeFrom = exch.origRow.number;
      sale.exchangeReturnId = done.ret.id;
      sale.exchangeLines = done.ret.lines.map((l) => ({ qty: l.qty, name: l.name }));
      sale.exchangeRefundBack = leftoverC > 0 ? toDollars(leftoverC) : 0;
      db.prepare("UPDATE sales SET payload = ? WHERE id = ?").run(JSON.stringify(sale), saleId);
      updated.push(...done.updated);
      exchangeOut = { sale: saleOut(exch.origRow, returnsFor(db, [exch.origRow.id]).get(exch.origRow.id) || []), return: done.ret };
    }

    if (quote) {
      db.prepare("UPDATE quotes SET status = 'converted', receipt_no = ?, version = version + 1, updated_at = ? WHERE id = ?").run(number, ts, quote.id);
      addAudit(db, { staffId, staffName: cashier, registerId: reg.id, action: "quote sold", tableName: "quotes", recordId: quote.number, detail: { receipt: number } });
    }

    if (bin && cust && (cust.tax_id || "") !== bin) {
      db.prepare("UPDATE customers SET tax_id = ?, version = version + 1, updated_at = ? WHERE id = ?").run(bin, ts, cust.id);
      addAudit(db, { staffId, staffName: cashier, registerId: reg.id, action: "customer edited", tableName: "customers", recordId: customerId, detail: { tax_id: [cust.tax_id || "", bin] } });
    }

    const audit = (action, detail) => addAudit(db, { staffId, staffName: cashier, registerId: reg.id, action, tableName: "sales", recordId: number, detail });
    audit("sale", { total_cents: totalC, tender: input.tender, lines: lines.length });
    if (offline) audit("offline sale sent", { made_at: offline.at, ...(totalDiffers || {}) });
    if (totals.discount) audit("discount", { discount_cents: toCents(totals.discount) });
    lines.forEach((l) => {
      // The price the customer should have paid: the shelf price, or their price level's price. Only a different price is flagged.
      const expected = accounts.levelPrice(l.listPrice, l.cost, level);
      if (Math.abs(l.price - expected) > 0.004) audit("price changed", { sku: l.sku, from_cents: toCents(expected), to_cents: toCents(l.price) });
    });

    return { ok: true, status: 201, value: { ...sale, voided: false, stock: newStock, updated, ...(exchangeOut ? { exchange: exchangeOut } : {}) } };
  });
}

// ---- reading sales back ---------------------------------------------------

function localDayRange(date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ""));
  if (!m) return null;
  const start = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
  const end = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1, 0, 0, 0, 0);
  if (Number.isNaN(start.getTime())) return null;
  return { from: start.toISOString(), to: end.toISOString() };
}

// Sales for the history and report screens, oldest first. Default: the last 60 days.
// A sale from before the window is included if it was returned or voided inside the window,
// so the end-of-day screen can still show that day's refunds.
function listSales(db, { fromDate, toDate, limit } = {}) {
  const cap = Math.min(Math.max(Number(limit) || 2000, 1), 5000);
  const lo = fromDate ? localDayRange(fromDate) : null;
  const hi = toDate ? localDayRange(toDate) : null;
  const from = lo ? lo.from : new Date(Date.now() - 60 * 24 * 3600 * 1000).toISOString();
  const to = hi ? hi.to : "9999-12-31T00:00:00.000Z";
  const rows = db.prepare(`
    SELECT * FROM sales
    WHERE (at >= ? AND at < ?)
       OR id IN (SELECT sale_id FROM returns WHERE created_at >= ? AND created_at < ?)
       OR (voided_at >= ? AND voided_at < ?)
    ORDER BY id DESC LIMIT ?
  `).all(from, to, from, to, from, to, cap).reverse();
  const rets = returnsFor(db, rows.map((r) => r.id));
  return rows.map((r) => saleOut(r, rets.get(r.id) || []));
}

// One day's totals, worked out from the database rows themselves (not from the receipts),
// by the till's own rules: a sale counts on the day it was made, and a return or a void is
// taken off on the day it HAPPENED (a voided sale still counts on its original day).
function dailyReport(db, date, registerCode) {
  const range = localDayRange(date);
  if (!range) return fail(400, "Date must look like 2026-11-14.");
  let reg = null;
  if (registerCode) {
    reg = db.prepare("SELECT id, code FROM registers WHERE lower(code) = lower(?) OR lower(prefix) = lower(?)").get(registerCode, registerCode);
    if (!reg) return fail(404, "That register was not found.");
  }
  const rf = reg ? " AND register_id = ?" : "";
  const inDay = (col) => `${col} >= ? AND ${col} < ?`;
  const dayArgs = [range.from, range.to];
  const regArgs = reg ? [reg.id] : [];

  const sales = db.prepare(`SELECT * FROM sales WHERE ${inDay("at")}${rf}`).all(...dayArgs, ...regArgs);
  const returns = db.prepare(`SELECT * FROM returns WHERE ${inDay("created_at")}${rf}`).all(...dayArgs, ...regArgs);
  const voids = db.prepare(`SELECT * FROM sales WHERE voided = 1 AND ${inDay("voided_at")}${reg ? " AND lower(void_register) = lower(?)" : ""}`)
    .all(...dayArgs, ...(reg ? [reg.code] : []));

  const sum = (rows, key) => rows.reduce((a, r) => a + r[key], 0);
  const net = (s) => {
    const n = tax.netOfDiscount({ subtotal: s.subtotal_cents / 100, vat: s.tax_cents / 100, total: s.total_cents / 100 });
    return { ex: toCents(n.netEx), vat: toCents(n.netVat) };
  };

  let soldEx = 0, soldVat = 0;
  for (const s of sales) { const n = net(s); soldEx += n.ex; soldVat += n.vat; }
  let refEx = sum(returns, "ex_vat_cents"), refVat = sum(returns, "vat_cents");
  const retTotal = sum(returns, "total_cents");
  let voidTotal = 0;
  for (const s of voids) { const n = net(s); refEx += n.ex; refVat += n.vat; voidTotal += s.total_cents; }

  // Money by method: taken on the day's sales, less refunds paid back on the day.
  const byMethod = {};
  const add = (method, cents) => { byMethod[method] = (byMethod[method] || 0) + cents; };
  // (payments flagged "earlier" belong to a layaway: they were counted on the day they were paid)
  db.prepare(`SELECT p.method AS method, SUM(p.amount_cents) AS cents FROM payments p JOIN sales s ON s.id = p.sale_id WHERE p.earlier = 0 AND ${inDay("s.at")}${reg ? " AND s.register_id = ?" : ""} GROUP BY p.method`)
    .all(...dayArgs, ...regArgs).forEach((r) => add(r.method, r.cents));
  // Layaway money in (deposits and payments) and out (refunds on cancelled layaways), on the day it moved.
  let layInCents = 0, layInCount = 0, layOutCents = 0;
  db.prepare(`SELECT method, SUM(amount_cents) AS cents, COUNT(*) AS n FROM layaway_payments WHERE ${inDay("created_at")}${rf} GROUP BY method`)
    .all(...dayArgs, ...regArgs).forEach((r) => { add(r.method, r.cents); layInCents += r.cents; layInCount += r.n; });
  db.prepare(`SELECT cp.method AS method, SUM(cp.amount_cents) AS cents FROM layaway_cancel_payments cp JOIN layaway_cancels c ON c.id = cp.cancel_id WHERE ${inDay("c.created_at")}${reg ? " AND c.register_id = ?" : ""} GROUP BY cp.method`)
    .all(...dayArgs, ...regArgs).forEach((r) => { add(r.method, -r.cents); layOutCents += r.cents; });
  db.prepare(`SELECT rp.method AS method, SUM(rp.amount_cents) AS cents FROM return_payments rp JOIN returns r ON r.id = rp.return_id WHERE rp.method <> 'Exchange credit' AND ${inDay("r.created_at")}${reg ? " AND r.register_id = ?" : ""} GROUP BY rp.method`)
    .all(...dayArgs, ...regArgs).forEach((r) => add(r.method, -r.cents));
  for (const s of voids) {
    db.prepare("SELECT method, amount_cents FROM payments WHERE sale_id = ?").all(s.id).forEach((p) => add(p.method, -p.amount_cents));
  }
  // Customers paying off their charge accounts (money in, by how they paid) and store credit paid back (money out).
  let acctInCents = 0, acctInCount = 0, acctOutCents = 0;
  db.prepare(`SELECT method, SUM(-amount_cents) AS cents, COUNT(*) AS n FROM account_entries WHERE kind = 'payment' AND ${inDay("created_at")}${rf} GROUP BY method`)
    .all(...dayArgs, ...regArgs).forEach((r) => { add(r.method, r.cents); acctInCents += r.cents; acctInCount += r.n; });
  db.prepare(`SELECT method, SUM(amount_cents) AS cents FROM account_entries WHERE kind = 'payout' AND ${inDay("created_at")}${rf} GROUP BY method`)
    .all(...dayArgs, ...regArgs).forEach((r) => { add(r.method, -r.cents); acctOutCents += r.cents; });

  // Units and cost: what went out, less what came back (returns and voids).
  const lineAgg = (where, args) => db.prepare(`SELECT COALESCE(SUM(l.qty), 0) AS units, COALESCE(SUM(l.qty * COALESCE(l.cost_cents, 0)), 0) AS cost FROM sale_lines l JOIN sales s ON s.id = l.sale_id WHERE ${where}`).get(...args);
  const sold = lineAgg(`${inDay("s.at")}${reg ? " AND s.register_id = ?" : ""}`, [...dayArgs, ...regArgs]);
  const back = db.prepare(`
    SELECT COALESCE(SUM(rl.qty), 0) AS units, COALESCE(SUM(rl.qty * COALESCE(sl.cost_cents, 0)), 0) AS cost
    FROM return_lines rl JOIN returns r ON r.id = rl.return_id LEFT JOIN sale_lines sl ON sl.id = rl.sale_line_id
    WHERE ${inDay("r.created_at")}${reg ? " AND r.register_id = ?" : ""}
  `).get(...dayArgs, ...regArgs);
  let voidUnits = 0, voidCost = 0;
  for (const s of voids) {
    const a = lineAgg("s.id = ?", [s.id]);
    voidUnits += a.units; voidCost += a.cost;
  }

  const totalCents = sum(sales, "total_cents");
  return {
    ok: true,
    status: 200,
    value: {
      date,
      register: registerCode || "all",
      saleCount: sales.length,
      subtotalCents: sum(sales, "subtotal_cents"),
      taxCents: sum(sales, "tax_cents"),
      discountCents: sum(sales, "discount_cents"),
      totalCents,
      returnCount: returns.length,
      returnTotalCents: retTotal,
      voidCount: voids.length,
      voidTotalCents: voidTotal,
      refundTotalCents: retTotal + voidTotal,
      netSalesCents: soldEx - refEx,
      netVatCents: soldVat - refVat,
      netTotalCents: totalCents - retTotal - voidTotal,
      layawayInCents: layInCents,
      layawayInCount: layInCount,
      layawayOutCents: layOutCents,
      accountPaymentsCents: acctInCents,
      accountPaymentsCount: acctInCount,
      accountPayoutsCents: acctOutCents,
      byMethodCents: byMethod,
      units: r3(sold.units - back.units - voidUnits),
      costCents: Math.round(sold.cost - back.cost - voidCost)
    }
  };
}

module.exports = { reserveReceipts, createSale, listSales, dailyReport, saleOut, saleWithReturns, returnsFor, localDayRange, prepareLines, planStock, applyStock, discountError, checkLines, buildPayments };
