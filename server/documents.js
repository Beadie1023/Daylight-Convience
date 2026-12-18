/**
 * Held sales and quotes, shared by every register.
 *
 * - Each gets a number with the register's prefix (R1-H00001, R2-Q00007), so two
 *   registers can never issue the same number.
 * - Nothing is ever deleted. Recalling a held sale marks it "recalled"; declining,
 *   selling or removing a quote changes its status.
 * - Recalling is all-or-nothing: if two registers try to recall the same held sale
 *   at the same moment, only one gets it and the other is told it is gone.
 * - Money columns are whole cents. The items themselves are kept exactly as the till
 *   built them (in the payload), so recalling gives back the same sale.
 * - Every change is written to the audit log.
 */

const { nowIso, addAudit, nextDocumentNumber, resolveRegister } = require("./db");
const { centsToDollars, dollarsToCents } = require("./money");

const MAX_PAYLOAD_BYTES = 200 * 1024;
const MAX_LINES = 300;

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

function text(v, max) {
  return String(v == null ? "" : v).trim().slice(0, max);
}

function money(v, label) {
  const n = Number(v == null || v === "" ? 0 : v);
  if (!Number.isFinite(n) || n < 0) return { error: `${label} must be a number of 0 or more.` };
  return { cents: dollarsToCents(n) };
}

// Check the lines of a sale. Lines pass through as the till built them.
function checkItems(items) {
  if (!Array.isArray(items) || !items.length) return "There are no items.";
  if (items.length > MAX_LINES) return `Too many lines (the limit is ${MAX_LINES}).`;
  for (const [i, l] of items.entries()) {
    if (!l || typeof l !== "object") return `Line ${i + 1} is not valid.`;
    if (!text(l.sku, 80)) return `Line ${i + 1} has no item number.`;
    if (!Number.isFinite(Number(l.qty)) || Number(l.qty) <= 0) return `Line ${i + 1} needs a quantity above 0.`;
    if (!Number.isFinite(Number(l.price)) || Number(l.price) < 0) return `Line ${i + 1} needs a price of 0 or more.`;
  }
  return null;
}

function who(ctx) {
  return { staffId: (ctx && ctx.staffId) || null, name: (ctx && ctx.actor) || null };
}

function audit(db, ctx, registerId, action, table, recordId, detail) {
  const w = who(ctx);
  addAudit(db, { staffId: w.staffId, staffName: w.name, registerId, action, tableName: table, recordId, detail });
}

// ---- held sales ------------------------------------------------------------

function holdOut(r) {
  const p = JSON.parse(r.payload);
  return {
    id: r.id,
    number: r.number,
    name: r.name || "",
    at: r.created_at,
    by: r.staff_name || "",
    register: r.register_code || "",
    items: Array.isArray(p.items) ? p.items : [],
    discount: Number(p.discount) || 0,
    customerId: p.customerId || "c1",
    bin: p.bin || ""
  };
}

const HOLD_SELECT = "SELECT h.*, r.code AS register_code FROM holds h JOIN registers r ON r.id = h.register_id";

// Every open held sale, from every register.
function listHolds(db) {
  return db.prepare(`${HOLD_SELECT} WHERE h.status = 'open' ORDER BY h.id`).all().map(holdOut);
}

function createHold(db, input, ctx) {
  if (!input || typeof input !== "object") return fail(400, "Send the held sale as JSON.");
  const itemsError = checkItems(input.items);
  if (itemsError) return fail(400, itemsError);
  const disc = money(input.discount, "Discount");
  if (disc.error) return fail(400, disc.error);
  const payload = JSON.stringify({
    items: input.items,
    discount: Number(input.discount) || 0,
    customerId: text(input.customerId, 60) || "c1",
    bin: text(input.bin, 40)
  });
  if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) return fail(413, "That sale is too large to hold.");
  const name = text(input.name, 80) || "Held sale";
  return transaction(db, () => {
    const reg = resolveRegister(db, ctx && ctx.register);
    const number = nextDocumentNumber(db, reg.id, "hold", "H");
    const ts = nowIso();
    const w = who(ctx);
    const info = db.prepare(`
      INSERT INTO holds (number, name, register_id, staff_id, staff_name, payload, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)
    `).run(number, name, reg.id, w.staffId, w.name, payload, ts, ts);
    const id = Number(info.lastInsertRowid);
    audit(db, ctx, reg.id, "sale held", "holds", number, { name, lines: input.items.length });
    return { ok: true, status: 201, value: holdOut(db.prepare(`${HOLD_SELECT} WHERE h.id = ?`).get(id)) };
  });
}

// Take a held sale back to a register. Only one register can ever get it.
function recallHold(db, id, ctx) {
  return transaction(db, () => {
    const row = db.prepare(`${HOLD_SELECT} WHERE h.id = ?`).get(Number(id));
    if (!row) return fail(404, "That held sale was not found.");
    if (row.status !== "open") return fail(409, "Someone else already recalled that held sale.");
    const ts = nowIso();
    const w = who(ctx);
    const done = db.prepare("UPDATE holds SET status = 'recalled', recalled_at = ?, recalled_by = ?, updated_at = ? WHERE id = ? AND status = 'open'")
      .run(ts, w.name, ts, row.id);
    if (done.changes !== 1) return fail(409, "Someone else already recalled that held sale.");
    audit(db, ctx, row.register_id, "held sale recalled", "holds", row.number, { name: row.name });
    return { ok: true, status: 200, value: holdOut(row) };
  });
}

// ---- quotes ----------------------------------------------------------------

function quoteOut(r) {
  const p = JSON.parse(r.payload);
  const q = {
    no: r.number,
    at: r.created_at,
    by: r.staff_name || "",
    who: r.who || "",
    phone: r.phone || "",
    bin: r.tax_id || "",
    customerId: r.customer_ref || "c1",
    validUntil: r.valid_until,
    notes: r.notes || "",
    items: Array.isArray(p.items) ? p.items : [],
    subtotal: centsToDollars(r.subtotal_cents),
    vat: centsToDollars(r.vat_cents),
    discount: centsToDollars(r.discount_cents),
    total: centsToDollars(r.total_cents),
    status: r.status,
    store: p.store || undefined,
    register: r.register_code || ""
  };
  if (r.receipt_no) q.receiptNo = r.receipt_no;
  return q;
}

const QUOTE_SELECT = "SELECT q.*, r.code AS register_code FROM quotes q JOIN registers r ON r.id = q.register_id";

function listQuotes(db) {
  return db.prepare(`${QUOTE_SELECT} WHERE q.status <> 'removed' ORDER BY q.id DESC LIMIT 500`).all().reverse().map(quoteOut);
}

function createQuote(db, input, ctx) {
  if (!input || typeof input !== "object") return fail(400, "Send the quote as JSON.");
  const itemsError = checkItems(input.items);
  if (itemsError) return fail(400, itemsError);
  const sub = money(input.subtotal, "Subtotal");
  const vat = money(input.vat, "VAT");
  const disc = money(input.discount, "Discount");
  const total = money(input.total, "Total");
  const bad = [sub, vat, disc, total].find((m) => m.error);
  if (bad) return fail(400, bad.error);
  const validUntil = text(input.validUntil, 20);
  if (!validUntil) return fail(400, "Valid-until date is required.");
  const store = input.store && typeof input.store === "object" ? input.store : null;
  const payload = JSON.stringify({ items: input.items, store });
  if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) return fail(413, "That quote is too large.");
  return transaction(db, () => {
    const reg = resolveRegister(db, ctx && ctx.register);
    const number = nextDocumentNumber(db, reg.id, "quote", "Q");
    const ts = nowIso();
    const w = who(ctx);
    const info = db.prepare(`
      INSERT INTO quotes (number, register_id, staff_id, staff_name, customer_ref, who, phone, tax_id, notes, valid_until,
        status, subtotal_cents, vat_cents, discount_cents, total_cents, payload, version, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(number, reg.id, w.staffId, w.name, text(input.customerId, 60) || "c1", text(input.who, 200), text(input.phone, 60),
      text(input.bin, 40), text(input.notes, 1000), validUntil, sub.cents, vat.cents, disc.cents, total.cents, payload, ts, ts);
    audit(db, ctx, reg.id, "quote saved", "quotes", number, { total_cents: total.cents });
    return { ok: true, status: 201, value: quoteOut(db.prepare(`${QUOTE_SELECT} WHERE q.id = ?`).get(Number(info.lastInsertRowid))) };
  });
}

function changeQuoteStatus(db, number, ctx, { from, to, action, receiptNo }) {
  return transaction(db, () => {
    const row = db.prepare(`${QUOTE_SELECT} WHERE q.number = ?`).get(String(number));
    if (!row || row.status === "removed") return fail(404, "That quote was not found.");
    if (!from.includes(row.status)) {
      const msg = row.status === "converted" ? `That quote was already sold on receipt ${row.receipt_no || ""}.`.trim()
        : `That quote is already ${row.status}.`;
      return fail(409, msg);
    }
    const done = db.prepare("UPDATE quotes SET status = ?, receipt_no = COALESCE(?, receipt_no), version = version + 1, updated_at = ? WHERE id = ? AND status = ?")
      .run(to, receiptNo || null, nowIso(), row.id, row.status);
    if (done.changes !== 1) return fail(409, "Someone else changed that quote first.");
    audit(db, ctx, row.register_id, action, "quotes", row.number, receiptNo ? { receipt: receiptNo } : null);
    return { ok: true, status: 200, value: quoteOut(db.prepare(`${QUOTE_SELECT} WHERE q.id = ?`).get(row.id)) };
  });
}

const declineQuote = (db, number, ctx) => changeQuoteStatus(db, number, ctx, { from: ["open"], to: "declined", action: "quote declined" });

function convertQuote(db, number, receiptNo, ctx) {
  const r = text(receiptNo, 40);
  if (!r) return fail(400, "Send the receipt number the quote was sold on.");
  return changeQuoteStatus(db, number, ctx, { from: ["open"], to: "converted", action: "quote sold", receiptNo: r });
}

// "Delete" hides the quote. It stays in the database and the log.
const removeQuote = (db, number, ctx) => changeQuoteStatus(db, number, ctx, { from: ["open", "declined", "converted"], to: "removed", action: "quote removed" });

module.exports = { listHolds, createHold, recallHold, listQuotes, createQuote, declineQuote, convertQuote, removeQuote };
