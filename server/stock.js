/**
 * Stock control: adjusting, receiving deliveries and counting.
 *
 * - Quantity on hand only ever changes by a DIFFERENCE worked out inside one database transaction,
 *   never by writing back a number the screen remembered. So a sale at another register while
 *   someone is counting, receiving or adjusting is never lost.
 * - Every change is recorded in stock_movements (who, when, how much, why) and in the audit log.
 * - Receiving keeps the average cost of what is on the shelf (old stock at the old cost, new stock at the new).
 * - One stock count can be open in the shop at a time. Anyone can count lines into it; a manager applies it.
 *   Applying adds or removes only the difference found since each item was counted, so sales made
 *   during the count stay.
 * - Sending the same request twice (clientRef) does it once.
 */

const { nowIso, addAudit, resolveRegister } = require("./db");
const { productOut } = require("./catalog");
const accounting = require("./accounting");

const STOCK_ALL = "__all__";
const STOCK_UNTRACKED = "__untracked__";
const MAX_QTY = 1000000;

function fail(status, error, extra) { return { ok: false, status, error, ...(extra || {}) }; }
const text = (v, max) => String(v == null ? "" : v).trim().slice(0, max);
const r3 = (n) => Math.round((Number(n) + Number.EPSILON) * 1000) / 1000;
const money = (cents) => Math.round(cents) / 100;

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

function findProduct(db, sku) {
  return db.prepare("SELECT * FROM products WHERE sku = ? AND active = 1").get(text(sku, 80));
}

// A quantity typed by a person: a number above zero (whole numbers unless the item is sold by weight or length).
function quantity(value, product, { allowZero = false, allowNegative = false } = {}) {
  const n = Number(value);
  if (value === "" || value == null || !Number.isFinite(n)) return { error: "Enter a quantity." };
  if (Math.abs(n) > MAX_QTY) return { error: "That quantity is too large." };
  if (!allowNegative && n < 0) return { error: "The quantity cannot be negative." };
  if (!allowZero && n === 0) return { error: "Enter a quantity above 0." };
  if (!(product && product.unit) && !Number.isInteger(n)) return { error: `${product ? product.name : "This item"} is counted in whole numbers.` };
  return { value: r3(n) };
}

function movement(db, m) {
  db.prepare(`INSERT INTO stock_movements (product_id, sku, kind, qty_change, stock_after, cost_cents, reference, reason, staff_name, register_id, client_ref, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(m.product.id, m.product.sku, m.kind, m.change, m.after, m.costCents ?? null, m.reference ?? null, m.reason ?? null, m.by, m.registerId ?? null, m.clientRef ?? null, m.ts);
}

const who = (ctx) => text(ctx && ctx.actor, 80) || "Staff";
const freshProduct = (db, id) => productOut(db.prepare("SELECT * FROM products WHERE id = ?").get(id));

// ---------------------------------------------------------------------------
// Adjust one item by a difference (positive adds, negative removes).
// ---------------------------------------------------------------------------
function adjust(db, input, ctx) {
  if (!input || typeof input !== "object") return fail(400, "Send the adjustment as JSON.");
  const reason = text(input.reason, 200);
  const clientRef = text(input.clientRef, 64) || null;
  return transaction(db, () => {
    if (clientRef) {
      const dup = db.prepare("SELECT product_id FROM stock_movements WHERE client_ref = ?").get(clientRef);
      if (dup) return { ok: true, status: 200, duplicate: true, value: { product: freshProduct(db, dup.product_id) } };
    }
    const p = findProduct(db, input.sku);
    if (!p) return fail(404, "That item was not found.");
    const q = quantity(input.delta, p, { allowNegative: true });
    if (q.error) return fail(400, q.error);
    const reg = resolveRegister(db, ctx && ctx.register);
    const ts = nowIso();
    let after, startedTracking = false;
    if (p.no_track) {
      if (q.value < 0) return fail(409, `${p.name} is not tracked yet, so there is nothing to remove.`);
      after = q.value; startedTracking = true;
    } else {
      after = r3(p.stock + q.value);
      if (after < 0) return fail(409, `Stock can't go below zero. ${p.name} has ${r3(p.stock)} on hand.`, { sku: p.sku, onHand: r3(p.stock) });
    }
    db.prepare("UPDATE products SET stock = ?, no_track = 0, version = version + 1, updated_at = ? WHERE id = ?").run(after, ts, p.id);
    movement(db, { product: p, kind: "adjust", change: startedTracking ? after : q.value, after, reason, by: who(ctx), registerId: reg.id, clientRef, ts });
    addAudit(db, { staffId: ctx && ctx.staffId, staffName: who(ctx), registerId: reg.id, action: "stock adjusted", tableName: "products", recordId: p.sku,
      detail: { change: q.value, from: p.no_track ? null : r3(p.stock), to: after, reason, started_tracking: startedTracking } });
    return { ok: true, status: 200, value: { product: freshProduct(db, p.id) } };
  });
}

// ---------------------------------------------------------------------------
// Receiving a delivery.
// ---------------------------------------------------------------------------
function receiptOut(row) {
  const payload = JSON.parse(row.payload || "{}");
  return {
    id: "D" + row.id, at: row.created_at, by: row.staff_name || "", supplier: row.supplier || "", ref: row.invoice_no || "",
    lines: payload.lines || [], total: money(row.total_cents || 0), bill: row.purchase_number || ""
  };
}

function receive(db, input, ctx) {
  if (!input || typeof input !== "object") return fail(400, "Send the delivery as JSON.");
  if (!Array.isArray(input.lines) || input.lines.length < 1) return fail(400, "Add at least one item to the delivery.");
  if (input.lines.length > 300) return fail(400, "A delivery can have up to 300 lines. Split it into two.");
  const supplier = text(input.supplier, 120);
  const ref = text(input.ref, 80);
  const clientRef = text(input.clientRef, 64) || null;
  return transaction(db, () => {
    if (clientRef) {
      const dup = db.prepare("SELECT * FROM receiving WHERE client_ref = ?").get(clientRef);
      if (dup) return { ok: true, status: 200, duplicate: true, value: { receipt: receiptOut(dup), updated: [] } };
    }
    const reg = resolveRegister(db, ctx && ctx.register);
    const ts = nowIso();
    const lines = [];
    const touched = new Set();
    const pending = []; // movements are written once the delivery has its number
    let totalCents = 0;
    for (const raw of input.lines) {
      const p = findProduct(db, raw && raw.sku);
      if (!p) return fail(404, `Item ${text(raw && raw.sku, 40) || "(blank)"} was not found.`);
      const q = quantity(raw.qty, p);
      if (q.error) return fail(400, `${p.name}: ${q.error}`);
      const cost = raw.cost === "" || raw.cost == null ? 0 : Number(raw.cost);
      if (!Number.isFinite(cost) || cost < 0 || cost > 1000000) return fail(400, `${p.name}: the unit cost must be 0 or more.`);
      const costC = Math.round(cost * 100);
      // read the row again: the same item may appear on two lines
      const cur = db.prepare("SELECT * FROM products WHERE id = ?").get(p.id);
      let newCostC = cur.cost_cents, after = cur.stock;
      if (!cur.no_track) {
        if (costC > 0) newCostC = cur.stock > 0 ? Math.round((cur.stock * cur.cost_cents + q.value * costC) / (cur.stock + q.value)) : costC;
        after = r3(cur.stock + q.value);
        pending.push({ product: cur, change: q.value, after, costCents: costC || null });
      } else if (costC > 0) {
        newCostC = costC;
      }
      db.prepare("UPDATE products SET stock = ?, cost_cents = ?, version = version + 1, updated_at = ? WHERE id = ?").run(after, newCostC, ts, p.id);
      touched.add(p.id);
      lines.push({ sku: p.sku, name: p.name, qty: q.value, cost: money(costC), untracked: Boolean(cur.no_track) });
      totalCents += Math.round(q.value * costC);
    }
    const by = who(ctx);
    const info = db.prepare(`INSERT INTO receiving (register_id, staff_id, supplier, invoice_no, payload, client_ref, staff_name, total_cents, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(reg.id, (ctx && ctx.staffId) || null, supplier, ref, JSON.stringify({ lines }), clientRef, by, totalCents, ts, ts);
    const id = "D" + Number(info.lastInsertRowid);
    pending.forEach((m) => movement(db, { ...m, kind: "receive", reference: id, reason: [supplier, ref].filter(Boolean).join(" "), by, registerId: reg.id, ts }));
    addAudit(db, { staffId: ctx && ctx.staffId, staffName: by, registerId: reg.id, action: "delivery received", tableName: "receiving", recordId: id,
      detail: { supplier, ref, lines: lines.length, total_cents: totalCents } });

    // The supplier's bill, entered in the same step. If the bill cannot be saved (for example the same supplier invoice is already
    // entered) the whole delivery is refused, so stock and the purchase ledger can never disagree.
    let bill = null;
    const wantBill = input.bill && typeof input.bill === "object" && input.bill.create !== false;
    if (wantBill) {
      const b = input.bill;
      if (!supplier) return fail(400, "Enter the supplier's name to create a bill from this delivery.");
      const other = b.otherCharges === undefined || b.otherCharges === "" ? 0 : Number(b.otherCharges);
      if (!Number.isFinite(other) || other < 0 || Math.abs(Math.round(other * 100) / 100 - other) > 1e-6) return fail(400, "Other charges must be an amount of zero or more, with at most two decimals.");
      const exCents = totalCents + Math.round(other * 100);
      if (exCents <= 0) return fail(400, "To create a bill, enter the unit cost on the delivery lines (or other charges). Or untick the bill.");
      const made = accounting.createPurchase(db, {
        kind: "stock",
        supplier,
        reference: ref,
        description: `Delivery ${id}`,
        category: "Stock for resale",
        billDate: text(b.billDate, 10) || accounting.localDay(ts),
        exAmount: (exCents / 100).toFixed(2),
        vatAmount: b.vatAmount === undefined || b.vatAmount === "" ? "0" : b.vatAmount,
        haveInvoice: b.haveInvoice === undefined ? true : Boolean(b.haveInvoice),
        paidDate: text(b.paidDate, 10),
        paidMethod: text(b.paidMethod, 20),
        clientRef: clientRef ? `bill:${clientRef}` : undefined
      }, ctx, { inTransaction: true, receivingId: id });
      if (!made.ok) return { ...made, error: made.status === 409 ? `${made.error} Untick "Create the supplier bill" if it was already entered.` : made.error };
      bill = made.value;
      db.prepare("UPDATE receiving SET purchase_number = ? WHERE id = ?").run(bill.number, Number(info.lastInsertRowid));
    }
    const row = db.prepare("SELECT * FROM receiving WHERE id = ?").get(Number(info.lastInsertRowid));
    return { ok: true, status: 201, value: { receipt: receiptOut(row), bill, updated: [...touched].map((pid) => freshProduct(db, pid)) } };
  });
}

function listReceipts(db, limit = 20) {
  const n = Math.min(100, Math.max(1, Math.floor(Number(limit)) || 20));
  return db.prepare("SELECT * FROM receiving ORDER BY id DESC LIMIT ?").all(n).reverse().map(receiptOut);
}

// ---------------------------------------------------------------------------
// Stock counts.
// ---------------------------------------------------------------------------
function countOut(row) {
  const p = JSON.parse(row.payload || "{}");
  return {
    id: String(row.id), name: row.name, scope: p.scope || STOCK_ALL, blind: Boolean(p.blind),
    startedAt: row.created_at, startedBy: row.staff_name || "", status: row.status,
    lines: p.lines || {},
    ...(p.appliedAt ? { appliedAt: p.appliedAt, appliedBy: p.appliedBy, summary: p.summary } : {})
  };
}

function listCounts(db) {
  const open = db.prepare("SELECT * FROM stock_counts WHERE status = 'open'").all();
  const past = db.prepare("SELECT * FROM stock_counts WHERE status != 'open' ORDER BY id DESC LIMIT 10").all();
  // oldest first, as the till screens expect
  return [...past.reverse(), ...open].map(countOut);
}

function startCount(db, input, ctx) {
  const name = text(input && input.name, 80) || `Count ${new Date().toLocaleDateString("en-BS")}`;
  const scope = text(input && input.scope, 80) || STOCK_ALL;
  const blind = Boolean(input && input.blind);
  const clientRef = text(input && input.clientRef, 64) || null;
  return transaction(db, () => {
    if (clientRef) {
      const dup = db.prepare("SELECT * FROM stock_counts WHERE client_ref = ?").get(clientRef);
      if (dup) return { ok: true, status: 200, duplicate: true, value: { count: countOut(dup) } };
    }
    if (scope !== STOCK_ALL && scope !== STOCK_UNTRACKED && !db.prepare("SELECT 1 FROM products WHERE active = 1 AND category = ?").get(scope)) {
      return fail(400, "That department was not found.");
    }
    const open = db.prepare("SELECT name FROM stock_counts WHERE status = 'open'").get();
    if (open) return fail(409, `A count is already open: ${open.name}. Finish or discard it first. Everyone counts into the same one.`);
    const reg = resolveRegister(db, ctx && ctx.register);
    const ts = nowIso();
    const by = who(ctx);
    const info = db.prepare("INSERT INTO stock_counts (register_id, staff_id, name, status, payload, client_ref, staff_name, created_at, updated_at) VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?)")
      .run(reg.id, (ctx && ctx.staffId) || null, name, JSON.stringify({ scope, blind, lines: {} }), clientRef, by, ts, ts);
    addAudit(db, { staffId: ctx && ctx.staffId, staffName: by, registerId: reg.id, action: "stock count started", tableName: "stock_counts", recordId: String(info.lastInsertRowid), detail: { name, scope, blind } });
    return { ok: true, status: 201, value: { count: countOut(db.prepare("SELECT * FROM stock_counts WHERE id = ?").get(Number(info.lastInsertRowid))) } };
  });
}

function openCountRow(db, id) {
  const row = db.prepare("SELECT * FROM stock_counts WHERE id = ?").get(Number(id));
  if (!row) return { error: fail(404, "That count was not found.") };
  if (row.status !== "open") return { error: fail(409, `That count is already ${row.status}.`) };
  return { row };
}

// Count one item. mode "set" replaces what was counted; "add" adds to it (same item in two places).
function countLine(db, id, input, ctx) {
  return transaction(db, () => {
    const found = openCountRow(db, id);
    if (found.error) return found.error;
    const p = findProduct(db, input && input.sku);
    if (!p) return fail(404, "That item was not found.");
    const q = quantity(input.counted, p, { allowZero: true });
    if (q.error) return fail(400, q.error);
    const mode = input.mode === "add" ? "add" : "set";
    const payload = JSON.parse(found.row.payload);
    const old = payload.lines[p.sku];
    const base = mode === "add" && old ? old.counted : 0;
    // "sys" is what the system said when this item was FIRST counted: the count applies only the difference from it.
    const line = { sku: p.sku, counted: r3(base + q.value), sys: mode === "add" && old ? old.sys : p.stock, noTrack: mode === "add" && old ? old.noTrack : Boolean(p.no_track), at: nowIso(), by: who(ctx) };
    payload.lines[p.sku] = line;
    db.prepare("UPDATE stock_counts SET payload = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(payload), nowIso(), found.row.id);
    return { ok: true, status: 200, value: { line, lineCount: Object.keys(payload.lines).length } };
  });
}

const inScope = (p, scope) => scope === STOCK_ALL || (scope === STOCK_UNTRACKED ? Boolean(p.no_track) : p.category === scope);

// Make the count real. Only the difference found since each item was counted is added or removed.
function applyCount(db, id, input, ctx) {
  const zero = Boolean(input && input.zero);
  return transaction(db, () => {
    const found = openCountRow(db, id);
    if (found.error) return found.error;
    const reg = resolveRegister(db, ctx && ctx.register);
    const payload = JSON.parse(found.row.payload);
    const ts = nowIso();
    const by = who(ctx);
    const ref = "C" + found.row.id;
    const changed = new Set();
    let n = 0, units = 0, valCents = 0;
    const set = db.prepare("UPDATE products SET stock = ?, no_track = 0, version = version + 1, updated_at = ? WHERE id = ?");
    const apply = (p, after) => {
      const before = p.no_track ? 0 : p.stock;
      set.run(after, ts, p.id);
      changed.add(p.id);
      const d = r3(after - before);
      if (d || p.no_track) movement(db, { product: p, kind: "count", change: d, after, reference: ref, reason: found.row.name, by, registerId: reg.id, ts });
      if (d) { n++; units += d; valCents += d * p.cost_cents; }
    };
    for (const l of Object.values(payload.lines)) {
      const p = findProduct(db, l.sku);
      if (!p) continue;
      apply(p, l.noTrack ? l.counted : r3(Math.max(0, p.stock + (l.counted - l.sys))));
    }
    if (zero) {
      for (const p of db.prepare("SELECT * FROM products WHERE active = 1").all()) {
        if (inScope(p, payload.scope) && !payload.lines[p.sku]) apply(p, 0);
      }
    }
    payload.appliedAt = ts; payload.appliedBy = by;
    payload.summary = { changed: n, units: r3(units), value: money(valCents), zero };
    db.prepare("UPDATE stock_counts SET status = 'applied', payload = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(payload), ts, found.row.id);
    addAudit(db, { staffId: ctx && ctx.staffId, staffName: by, registerId: reg.id, action: "stock count applied", tableName: "stock_counts", recordId: String(found.row.id),
      detail: { name: found.row.name, items_changed: n, net_units: r3(units), value_cents: Math.round(valCents), uncounted_set_to_zero: zero } });
    return { ok: true, status: 200, value: {
      count: countOut(db.prepare("SELECT * FROM stock_counts WHERE id = ?").get(found.row.id)),
      updated: [...changed].map((pid) => freshProduct(db, pid))
    } };
  });
}

function discardCount(db, id, ctx) {
  return transaction(db, () => {
    const found = openCountRow(db, id);
    if (found.error) return found.error;
    const reg = resolveRegister(db, ctx && ctx.register);
    db.prepare("UPDATE stock_counts SET status = 'discarded', updated_at = ? WHERE id = ?").run(nowIso(), found.row.id);
    addAudit(db, { staffId: ctx && ctx.staffId, staffName: who(ctx), registerId: reg.id, action: "stock count discarded", tableName: "stock_counts", recordId: String(found.row.id), detail: { name: found.row.name } });
    return { ok: true, status: 200, value: { count: countOut(db.prepare("SELECT * FROM stock_counts WHERE id = ?").get(found.row.id)) } };
  });
}

module.exports = { adjust, receive, listReceipts, listCounts, startCount, countLine, applyCount, discardCount, STOCK_ALL, STOCK_UNTRACKED };
