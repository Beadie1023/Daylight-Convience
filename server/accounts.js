/**
 * Customer accounts: charge accounts, store credit, price levels and customer history.
 *
 * One ledger holds everything. A row in account_entries is one movement on a customer's account:
 *   charge   +  a sale put on the account
 *   payment  -  the customer paid something off (Cash, Card, Cheque or Transfer)
 *   return   -  goods from an account sale came back
 *   void     -  an account sale was cancelled
 *   credit   -  a refund kept as store credit instead of money
 *   payout   +  store credit paid back to the customer as money
 *   adjust   +/- a manager's correction or write-off, with a reason
 * The balance is the sum of the rows. A balance above zero is what the customer owes. A balance below zero is
 * store credit, and it is used first the next time the customer charges something.
 *
 * Rules kept from the rest of the server:
 *  - Money is whole cents. Rows are never edited or deleted: a mistake is corrected by another row.
 *  - Every change is written to the audit log (who, which register, what).
 *  - Every posting happens inside the same database transaction as the sale, return or payment that caused it,
 *    so the ledger and the till can never disagree. Two registers charging the same account at the same moment
 *    are taken one after the other, so the credit limit cannot be passed by both.
 *  - A payment sent twice (same clientRef) is applied once.
 *
 * Ageing: payments are applied to the oldest charges first (balance-forward). A charge is due its customer's
 * terms (days) after the day it was made, and is "overdue" from the day after that.
 */

const { nowIso, addAudit, nextDocumentNumber, resolveRegister } = require("./db");
const { localDay, addDays, validDate } = require("./accounting");

const PAY_METHODS = ["Cash", "Card", "Cheque", "Transfer"];
const MAX_CENTS = 100000000; // $1,000,000
const MAX_TERMS_DAYS = 365;

const fail = (status, error, extra) => ({ ok: false, status, error, ...(extra || {}) });
const text = (v, max) => String(v == null ? "" : v).trim().slice(0, max);
const dollars = (c) => (Math.round(c) / 100).toFixed(2);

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

// An amount typed by a person, in dollars, as whole cents. Positive and at most two decimals.
function amountCents(v, label) {
  if (v === "" || v == null) return { error: `Enter ${label}.` };
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return { error: `${label[0].toUpperCase()}${label.slice(1)} must be more than 0.` };
  if (n * 100 > MAX_CENTS) return { error: `${label[0].toUpperCase()}${label.slice(1)} is too large.` };
  const cents = Math.round(n * 100);
  if (Math.abs(cents / 100 - n) > 1e-6) return { error: `${label[0].toUpperCase()}${label.slice(1)} can have at most two decimal places.` };
  return { cents };
}

// ---- finding a customer ----------------------------------------------------------------------------

// Same ids the till uses: the old till's id if the customer came from it, otherwise "s" + the row number.
function customerRow(db, id) {
  const sid = String(id);
  let row = db.prepare("SELECT * FROM customers WHERE external_id = ? AND active = 1").get(sid);
  if (!row) {
    const m = /^s(\d+)$/.exec(sid);
    if (m) row = db.prepare("SELECT * FROM customers WHERE id = ? AND external_id IS NULL AND active = 1").get(Number(m[1]));
  }
  return row || null;
}
const customerKey = (r) => r.external_id || "s" + r.id;

function balanceCents(db, customerId) {
  return db.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS b FROM account_entries WHERE customer_id = ?").get(customerId).b;
}

// What a customer may charge up to. A customer without a charge account may still spend store credit they hold.
const limitCents = (row) => (row.account_enabled ? row.credit_limit_cents : 0);

// ---- price levels ----------------------------------------------------------------------------------

// The price levels are kept in their own row (not in the shop settings), so saving the Settings screen can never wipe them.
const LEVELS_KEY = "priceLevels";
const MAX_LEVELS = 12;

function getPriceLevels(db) {
  const row = db.prepare("SELECT value FROM accounting_prefs WHERE key = ?").get(LEVELS_KEY);
  if (!row) return [];
  try {
    const v = JSON.parse(row.value);
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

/** Save the whole list of price levels: [{ name, discountPct, floorAtCost }]. Manager only (the route checks). */
function putPriceLevels(db, input, ctx) {
  const list = input && Array.isArray(input.levels) ? input.levels : null;
  if (!list) return fail(400, "Send the price levels as a list.");
  if (list.length > MAX_LEVELS) return fail(400, `There can be at most ${MAX_LEVELS} price levels.`);
  const seen = new Set();
  const clean = [];
  for (const [i, l] of list.entries()) {
    const name = text(l && l.name, 40);
    if (!name) return fail(400, `Price level ${i + 1} needs a name.`);
    if (seen.has(name.toLowerCase())) return fail(400, `There are two price levels called "${name}".`);
    seen.add(name.toLowerCase());
    const pct = Number(l.discountPct);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) return fail(400, `${name}: the discount must be from 0 to 100 percent.`);
    clean.push({ name, discountPct: Math.round(pct * 100) / 100, floorAtCost: l.floorAtCost !== false });
  }
  return transaction(db, () => {
    const before = getPriceLevels(db);
    // A level that customers are on cannot be removed or renamed out from under them.
    for (const old of before) {
      if (clean.some((c) => c.name === old.name)) continue;
      const users = db.prepare("SELECT COUNT(*) AS n FROM customers WHERE price_level = ? AND active = 1").get(old.name).n;
      if (users) return fail(409, `${users} customer${users === 1 ? " is" : "s are"} on the "${old.name}" level. Move them to another level first.`);
    }
    const ts = nowIso();
    db.prepare(`INSERT INTO accounting_prefs (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(LEVELS_KEY, JSON.stringify(clean), ts);
    const reg = resolveRegister(db, ctx && ctx.register);
    addAudit(db, { staffId: ctx && ctx.staffId, staffName: (ctx && ctx.actor) || "Manager", registerId: reg.id, action: "price levels saved", tableName: "accounting_prefs", recordId: LEVELS_KEY, detail: { before, after: clean } });
    return { ok: true, status: 200, value: { levels: clean } };
  });
}

/** The price level a customer is on, or null. `levels` is the list from getPriceLevels. */
function priceLevelFor(levels, row) {
  if (!row || !row.price_level) return null;
  return (levels || []).find((l) => l.name === row.price_level) || null;
}

/**
 * A customer's price for an item: the shelf price less the level's percentage, rounded to the cent. If the level says
 * "never below cost" the price stops at the item's cost (when that is lower than the shelf price).
 * The till screen uses the same formula (a test compares them).
 */
function levelPrice(listPrice, cost, level) {
  const list = Number(listPrice) || 0;
  if (!level) return list;
  const pct = Math.min(100, Math.max(0, Number(level.discountPct) || 0));
  let price = Math.round(list * (100 - pct)) / 100;
  if (level.floorAtCost !== false && cost > 0 && cost < list && price < cost) price = Math.round(cost * 100) / 100;
  return price;
}

// ---- posting to the ledger (called inside the caller's transaction) -------------------------------------

/**
 * Add one row to a customer's ledger. The caller holds the transaction.
 * amountCents: positive = the customer owes more, negative = owes less.
 */
function postEntry(db, e, ctx, regIn) {
  const reg = regIn || resolveRegister(db, ctx && ctx.register);
  const ts = e.ts || nowIso();
  const number = nextDocumentNumber(db, reg.id, "account", "A");
  const info = db.prepare(`
    INSERT INTO account_entries (number, customer_id, kind, amount_cents, method, sale_number, return_number, reference, note,
      register_id, staff_id, staff_name, client_ref, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(number, e.customerId, e.kind, e.amountCents, e.method || null, e.saleNumber || null, e.returnNumber || null,
    e.reference || null, e.note || null, reg.id, (ctx && ctx.staffId) || null, (ctx && ctx.actor) || "Counter", e.clientRef || null, ts);
  return { id: Number(info.lastInsertRowid), number, ts };
}

/** Can this customer put this much on their account right now? Returns null, or an error result. */
function chargeError(db, row, cents) {
  if (!row) return fail(400, "Choose the customer first. Walk-in customers cannot charge to an account.");
  const bal = balanceCents(db, row.id);
  const limit = limitCents(row);
  if (bal + cents <= limit) return null;
  if (!row.account_enabled) {
    return bal < 0
      ? fail(409, `${row.name} has no charge account and only $${dollars(-bal)} of store credit, which is less than $${dollars(cents)}. Take the rest another way.`, { balanceCents: bal })
      : fail(409, `${row.name} does not have a charge account. A manager can open one on the Customers screen.`, { balanceCents: bal });
  }
  const room = Math.max(0, limit - bal);
  return fail(409, `Over the credit limit: ${row.name} owes $${dollars(Math.max(bal, 0))} of a $${dollars(limit)} limit, so $${dollars(room)} is available and this sale is $${dollars(cents)}.`, { balanceCents: bal, limitCents: limit });
}

// ---- reading an account ----------------------------------------------------------------------------

function entryOut(r) {
  return {
    number: r.number,
    kind: r.kind,
    amountCents: r.amount_cents,
    method: r.method || "",
    sale: r.sale_number || "",
    return: r.return_number || "",
    reference: r.reference || "",
    note: r.note || "",
    by: r.staff_name || "",
    at: r.created_at
  };
}

/**
 * Apply credits (payments, returns, store credit) to the oldest charges first.
 * Returns the invoices still open with what is left of each, and any credit left over.
 */
function openInvoices(entries) {
  const charges = entries.filter((e) => e.amount_cents > 0).map((e) => ({ entry: e, left: e.amount_cents }));
  let credit = entries.filter((e) => e.amount_cents < 0).reduce((a, e) => a - e.amount_cents, 0);
  for (const c of charges) {
    if (credit <= 0) break;
    const take = Math.min(c.left, credit);
    c.left -= take;
    credit -= take;
  }
  return { open: charges.filter((c) => c.left > 0), creditLeft: credit };
}

const BUCKETS = ["current", "d30", "d60", "d90", "over90"];
function bucketOf(overdueDays) {
  if (overdueDays <= 0) return "current";
  if (overdueDays <= 30) return "d30";
  if (overdueDays <= 60) return "d60";
  if (overdueDays <= 90) return "d90";
  return "over90";
}

function ageEntries(entries, termsDays, asAt) {
  const { open, creditLeft } = openInvoices(entries);
  const buckets = Object.fromEntries(BUCKETS.map((b) => [b, 0]));
  const invoices = open.map((c) => {
    const date = localDay(c.entry.created_at);
    const due = addDays(date, termsDays);
    const overdueDays = Math.max(0, Math.round((Date.parse(asAt + "T00:00:00Z") - Date.parse(due + "T00:00:00Z")) / 86400000));
    const b = bucketOf(asAt > due ? overdueDays : 0);
    buckets[b] += c.left;
    return { number: c.entry.number, kind: c.entry.kind, sale: c.entry.sale_number || "", date, due, overdueDays, totalCents: c.entry.amount_cents, openCents: c.left, bucket: b };
  });
  return { invoices, buckets, creditCents: creditLeft };
}

function allEntries(db, customerId, upToIso) {
  return upToIso
    ? db.prepare("SELECT * FROM account_entries WHERE customer_id = ? AND created_at < ? ORDER BY created_at, id").all(customerId, upToIso)
    : db.prepare("SELECT * FROM account_entries WHERE customer_id = ? ORDER BY created_at, id").all(customerId);
}

function accountSummary(db, row, asAt) {
  const entries = allEntries(db, row.id);
  const bal = entries.reduce((a, e) => a + e.amount_cents, 0);
  const limit = limitCents(row);
  const aged = ageEntries(entries, row.terms_days, asAt);
  const overdue = aged.buckets.d30 + aged.buckets.d60 + aged.buckets.d90 + aged.buckets.over90;
  const lastPayment = [...entries].reverse().find((e) => e.kind === "payment");
  return {
    customerId: customerKey(row),
    name: row.name,
    enabled: Boolean(row.account_enabled),
    limitCents: row.credit_limit_cents,
    termsDays: row.terms_days,
    priceLevel: row.price_level || "",
    balanceCents: bal,
    owedCents: Math.max(bal, 0),
    creditCents: Math.max(-bal, 0),
    availableCents: Math.max(limit - bal, 0),
    overLimit: bal > limit && limit > 0,
    overdueCents: overdue,
    buckets: aged.buckets,
    invoices: aged.invoices,
    lastPayment: lastPayment ? { at: lastPayment.created_at, amountCents: -lastPayment.amount_cents, method: lastPayment.method || "" } : null
  };
}

function getAccount(db, id, q) {
  const row = customerRow(db, id);
  if (!row) return fail(404, "That customer was not found.");
  const asAt = text(q && q.asAt, 10) || localDay(nowIso());
  if (!validDate(asAt)) return fail(400, "The date is not a date.");
  const limit = Math.min(Math.max(Number(q && q.limit) || 100, 1), 1000);
  const recent = db.prepare("SELECT * FROM account_entries WHERE customer_id = ? ORDER BY id DESC LIMIT ?").all(row.id, limit);
  return { ok: true, status: 200, value: { ...accountSummary(db, row, asAt), entries: recent.map(entryOut) } };
}

/** Every customer's balance in one query, keyed by the till's customer id (used by the customer list). */
function balancesByCustomer(db) {
  const map = new Map();
  for (const r of db.prepare("SELECT customer_id, SUM(amount_cents) AS b FROM account_entries GROUP BY customer_id").all()) map.set(r.customer_id, r.b);
  return map;
}

// ---- taking and giving money ------------------------------------------------------------------------

function receivePayment(db, id, input, ctx) {
  if (!input || typeof input !== "object") return fail(400, "Send the payment as JSON.");
  const amt = amountCents(input.amount, "the payment amount");
  if (amt.error) return fail(400, amt.error);
  const method = text(input.method, 20);
  if (!PAY_METHODS.includes(method)) return fail(400, "A payment must be Cash, Card, Cheque or Transfer.");
  const reference = text(input.reference, 60);
  if ((method === "Cheque" || method === "Transfer") && !reference) return fail(400, method === "Cheque" ? "Enter the cheque number." : "Enter the transfer reference.");
  const note = text(input.note, 200);
  const clientRef = text(input.clientRef, 64);
  return transaction(db, () => {
    if (clientRef) {
      const dup = db.prepare("SELECT * FROM account_entries WHERE client_ref = ?").get(clientRef);
      if (dup) {
        const row = db.prepare("SELECT * FROM customers WHERE id = ?").get(dup.customer_id);
        return { ok: true, status: 200, duplicate: true, value: { entry: entryOut(dup), account: accountSummary(db, row, localDay(nowIso())) } };
      }
    }
    const row = customerRow(db, id);
    if (!row) return fail(404, "That customer was not found.");
    const bal = balanceCents(db, row.id);
    if (amt.cents > Math.max(bal, 0) && !input.allowCredit) {
      return fail(409, bal > 0
        ? `That is more than the $${dollars(bal)} owing. Keep the extra as store credit to go ahead.`
        : `${row.name} owes nothing. Keep the payment as store credit to go ahead.`, { balanceCents: bal, needsCreditOk: true });
    }
    const reg = resolveRegister(db, ctx && ctx.register);
    const e = postEntry(db, { customerId: row.id, kind: "payment", amountCents: -amt.cents, method, reference, note, clientRef }, ctx, reg);
    addAudit(db, { staffId: ctx && ctx.staffId, staffName: (ctx && ctx.actor) || "Counter", registerId: reg.id, action: "account payment", tableName: "account_entries",
      recordId: e.number, detail: { customer: customerKey(row), amount_cents: amt.cents, method, reference } });
    const entry = db.prepare("SELECT * FROM account_entries WHERE id = ?").get(e.id);
    return { ok: true, status: 201, value: { entry: entryOut(entry), account: accountSummary(db, row, localDay(nowIso())) } };
  });
}

/** Pay store credit back to the customer as money. Manager only (the route checks). */
function payoutCredit(db, id, input, ctx) {
  if (!input || typeof input !== "object") return fail(400, "Send the payout as JSON.");
  const amt = amountCents(input.amount, "the payout amount");
  if (amt.error) return fail(400, amt.error);
  const method = text(input.method, 20);
  if (!PAY_METHODS.includes(method)) return fail(400, "A payout must be Cash, Card, Cheque or Transfer.");
  const note = text(input.note, 200);
  const clientRef = text(input.clientRef, 64);
  return transaction(db, () => {
    if (clientRef) {
      const dup = db.prepare("SELECT * FROM account_entries WHERE client_ref = ?").get(clientRef);
      if (dup) {
        const row = db.prepare("SELECT * FROM customers WHERE id = ?").get(dup.customer_id);
        return { ok: true, status: 200, duplicate: true, value: { entry: entryOut(dup), account: accountSummary(db, row, localDay(nowIso())) } };
      }
    }
    const row = customerRow(db, id);
    if (!row) return fail(404, "That customer was not found.");
    const bal = balanceCents(db, row.id);
    if (-bal < amt.cents) return fail(409, `${row.name} has $${dollars(Math.max(-bal, 0))} of store credit, which is less than $${dollars(amt.cents)}.`, { balanceCents: bal });
    const reg = resolveRegister(db, ctx && ctx.register);
    const e = postEntry(db, { customerId: row.id, kind: "payout", amountCents: amt.cents, method, note, clientRef }, ctx, reg);
    addAudit(db, { staffId: ctx && ctx.staffId, staffName: (ctx && ctx.actor) || "Manager", registerId: reg.id, action: "store credit paid out", tableName: "account_entries",
      recordId: e.number, detail: { customer: customerKey(row), amount_cents: amt.cents, method } });
    const entry = db.prepare("SELECT * FROM account_entries WHERE id = ?").get(e.id);
    return { ok: true, status: 201, value: { entry: entryOut(entry), account: accountSummary(db, row, localDay(nowIso())) } };
  });
}

/** A manager's correction or write-off. A reason is required. amount is signed: negative reduces what is owed. */
function adjust(db, id, input, ctx) {
  if (!input || typeof input !== "object") return fail(400, "Send the adjustment as JSON.");
  const n = Number(input.amount);
  if (!Number.isFinite(n) || n === 0) return fail(400, "Enter the amount to adjust by (negative lowers what is owed).");
  const cents = Math.round(n * 100);
  if (Math.abs(cents / 100 - n) > 1e-6) return fail(400, "The amount can have at most two decimal places.");
  if (Math.abs(cents) > MAX_CENTS) return fail(400, "The amount is too large.");
  const note = text(input.note, 200);
  const clientRef = text(input.clientRef, 64);
  return transaction(db, () => {
    if (clientRef) {
      const dup = db.prepare("SELECT * FROM account_entries WHERE client_ref = ?").get(clientRef);
      if (dup) {
        const row = db.prepare("SELECT * FROM customers WHERE id = ?").get(dup.customer_id);
        return { ok: true, status: 200, duplicate: true, value: { entry: entryOut(dup), account: accountSummary(db, row, localDay(nowIso())) } };
      }
    }
    const row = customerRow(db, id);
    if (!row) return fail(404, "That customer was not found.");
    const reg = resolveRegister(db, ctx && ctx.register);
    const e = postEntry(db, { customerId: row.id, kind: "adjust", amountCents: cents, note, clientRef }, ctx, reg);
    addAudit(db, { staffId: ctx && ctx.staffId, staffName: (ctx && ctx.actor) || "Manager", registerId: reg.id, action: "account adjusted", tableName: "account_entries",
      recordId: e.number, detail: { customer: customerKey(row), amount_cents: cents, note } });
    const entry = db.prepare("SELECT * FROM account_entries WHERE id = ?").get(e.id);
    return { ok: true, status: 201, value: { entry: entryOut(entry), account: accountSummary(db, row, localDay(nowIso())) } };
  });
}

// ---- account settings (manager) ---------------------------------------------------------------------------

/**
 * Open or change a customer's charge account and price level. Uses the customer's row version like every other
 * customer edit, so two people cannot overwrite each other.
 */
function saveTerms(db, id, input, expectedVersion, ctx) {
  if (String(id) === "c1") return fail(400, "The Walk-in customer cannot have an account.");
  if (!input || typeof input !== "object") return fail(400, "Send the account settings as JSON.");
  const ver = Number(expectedVersion);
  if (!Number.isInteger(ver)) return fail(400, "Send the version you last saw (reload the list and try again).");
  const next = {};
  if (input.enabled !== undefined) next.account_enabled = input.enabled ? 1 : 0;
  if (input.limit !== undefined) {
    const n = Number(input.limit === "" ? 0 : input.limit);
    if (!Number.isFinite(n) || n < 0 || n * 100 > MAX_CENTS) return fail(400, "The credit limit must be $0 or more.");
    const c = Math.round(n * 100);
    if (Math.abs(c / 100 - n) > 1e-6) return fail(400, "The credit limit can have at most two decimal places.");
    next.credit_limit_cents = c;
  }
  if (input.termsDays !== undefined) {
    const d = Number(input.termsDays === "" ? 30 : input.termsDays);
    if (!Number.isInteger(d) || d < 0 || d > MAX_TERMS_DAYS) return fail(400, `Payment terms must be a whole number of days from 0 to ${MAX_TERMS_DAYS}.`);
    next.terms_days = d;
  }
  return transaction(db, () => {
    const row = customerRow(db, id);
    if (!row) return fail(404, "That customer was not found on the server.");
    if (row.version !== ver) return fail(409, "Someone else changed this customer first. Reload and try again.");
    if (input.priceLevel !== undefined) {
      const name = text(input.priceLevel, 60);
      if (name) {
        const levels = getPriceLevels(db);
        if (!levels.some((l) => l.name === name)) return fail(400, `There is no price level called "${name}". Add it in Settings first.`);
      }
      next.price_level = name || null;
    }
    if (next.account_enabled === 1 && (next.credit_limit_cents ?? row.credit_limit_cents) <= 0) return fail(400, "Set a credit limit above $0 to open a charge account.");
    if (next.account_enabled === 0 && balanceCents(db, row.id) > 0) return fail(409, `${row.name} still owes $${dollars(balanceCents(db, row.id))}. Take payment (or adjust the balance) before closing the account.`);
    const changes = {};
    for (const [k, v] of Object.entries(next)) if ((row[k] ?? null) !== v) changes[k] = [row[k] ?? null, v];
    if (!Object.keys(changes).length) return { ok: true, status: 200, value: accountSummary(db, row, localDay(nowIso())) };
    const merged = { ...row, ...next };
    db.prepare(`UPDATE customers SET account_enabled = ?, credit_limit_cents = ?, terms_days = ?, price_level = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ?`)
      .run(merged.account_enabled, merged.credit_limit_cents, merged.terms_days, merged.price_level ?? null, nowIso(), row.id, ver);
    const reg = resolveRegister(db, ctx && ctx.register);
    addAudit(db, { staffId: ctx && ctx.staffId, staffName: (ctx && ctx.actor) || "Manager", registerId: reg.id, action: "customer account terms", tableName: "customers", recordId: customerKey(row), detail: changes });
    const fresh = db.prepare("SELECT * FROM customers WHERE id = ?").get(row.id);
    return { ok: true, status: 200, value: { ...accountSummary(db, fresh, localDay(nowIso())), version: fresh.version } };
  });
}

// ---- reports ----------------------------------------------------------------------------------------------

/** Who owes what, aged by due date. Credits are listed separately. */
function agingReport(db, q) {
  const asAt = text(q && q.asAt, 10) || localDay(nowIso());
  if (!validDate(asAt)) return fail(400, "The date is not a date.");
  const hi = new Date(Date.parse(asAt + "T00:00:00Z") + 2 * 86400000).toISOString();
  const customers = db.prepare("SELECT * FROM customers WHERE id IN (SELECT DISTINCT customer_id FROM account_entries) ORDER BY name").all();
  const rows = [];
  const credits = [];
  const totals = { balanceCents: 0, ...Object.fromEntries(BUCKETS.map((b) => [b, 0])) };
  for (const c of customers) {
    // Entries up to the end of that day (local day), so an as-at date in the past ages what stood then.
    const entries = allEntries(db, c.id, hi).filter((e) => localDay(e.created_at) <= asAt);
    const bal = entries.reduce((a, e) => a + e.amount_cents, 0);
    if (bal < 0) { credits.push({ customerId: customerKey(c), name: c.name, creditCents: -bal }); continue; }
    if (bal === 0) continue;
    const aged = ageEntries(entries, c.terms_days, asAt);
    const overdue = aged.buckets.d30 + aged.buckets.d60 + aged.buckets.d90 + aged.buckets.over90;
    rows.push({ customerId: customerKey(c), name: c.name, phone: c.phone || "", termsDays: c.terms_days, limitCents: c.credit_limit_cents, balanceCents: bal, overdueCents: overdue, ...aged.buckets, oldestOverdueDays: Math.max(0, ...aged.invoices.map((i) => i.overdueDays)) });
    totals.balanceCents += bal;
    BUCKETS.forEach((b) => { totals[b] += aged.buckets[b]; });
  }
  rows.sort((a, b) => b.overdueCents - a.overdueCents || b.balanceCents - a.balanceCents);
  return { ok: true, status: 200, value: { asAt, customers: rows, credits, totals,
    note: "Payments are applied to the oldest charges first. A charge is overdue from the day after its due date (the day it was made plus the customer's terms)." } };
}

/** A customer statement for a period: opening balance, every movement with a running balance, closing balance, and what is overdue. */
function statement(db, id, q) {
  const row = customerRow(db, id);
  if (!row) return fail(404, "That customer was not found.");
  const today = localDay(nowIso());
  const to = text(q && q.to, 10) || today;
  const from = text(q && q.from, 10) || addDays(to, -90);
  if (!validDate(from) || !validDate(to)) return fail(400, "The dates are not dates.");
  if (from > to) return fail(400, "The start date is after the end date.");
  const entries = allEntries(db, row.id);
  const before = entries.filter((e) => localDay(e.created_at) < from);
  const during = entries.filter((e) => localDay(e.created_at) >= from && localDay(e.created_at) <= to);
  const upToEnd = entries.filter((e) => localDay(e.created_at) <= to);
  let running = before.reduce((a, e) => a + e.amount_cents, 0);
  const opening = running;
  const lines = during.map((e) => { running += e.amount_cents; return { ...entryOut(e), runningCents: running }; });
  const aged = ageEntries(upToEnd, row.terms_days, to);
  return { ok: true, status: 200, value: {
    customer: { id: customerKey(row), name: row.name, phone: row.phone || "", address: row.address || "", taxId: row.tax_id || "", email: row.email || "" },
    from, to, termsDays: row.terms_days, limitCents: row.credit_limit_cents,
    openingCents: opening, lines, closingCents: running,
    buckets: aged.buckets, invoices: aged.invoices, creditCents: aged.creditCents
  } };
}

/** What a customer has bought: lifetime spend (after returns and voids), visits, last visit, favourite items and recent sales. */
function history(db, id, q) {
  const row = customerRow(db, id);
  if (!row) return fail(404, "That customer was not found.");
  const limit = Math.min(Math.max(Number(q && q.limit) || 50, 1), 500);
  const sales = db.prepare("SELECT * FROM sales WHERE customer_id = ? ORDER BY at DESC, id DESC").all(row.id);
  const returnsBySale = new Map();
  for (const r of db.prepare("SELECT sale_id, SUM(total_cents) AS t FROM returns WHERE sale_id IN (SELECT id FROM sales WHERE customer_id = ?) GROUP BY sale_id").all(row.id)) returnsBySale.set(r.sale_id, r.t);
  let spend = 0, count = 0, last = null;
  for (const s of sales) {
    if (s.voided) continue;
    spend += s.total_cents - (returnsBySale.get(s.id) || 0);
    count += 1;
    if (!last) last = s.at;
  }
  const top = db.prepare(`
    SELECT l.sku, l.name, SUM(l.qty) AS qty, SUM(l.line_total_cents + l.tax_cents) AS value
    FROM sale_lines l JOIN sales s ON s.id = l.sale_id
    WHERE s.customer_id = ? AND s.voided = 0
    GROUP BY l.sku, l.name ORDER BY value DESC LIMIT 8
  `).all(row.id);
  return { ok: true, status: 200, value: {
    customerId: customerKey(row),
    name: row.name,
    lifetimeSpendCents: spend,
    saleCount: count,
    averageSaleCents: count ? Math.round(spend / count) : 0,
    lastVisit: last,
    firstSeen: sales.length ? sales[sales.length - 1].at : null,
    topItems: top.map((t) => ({ sku: t.sku, name: t.name, qty: t.qty, valueCents: t.value })),
    sales: sales.slice(0, limit).map((s) => ({
      receiptNo: s.number, at: s.at, totalCents: s.total_cents, tender: s.tender, voided: Boolean(s.voided),
      returnedCents: returnsBySale.get(s.id) || 0, register: (db.prepare("SELECT code FROM registers WHERE id = ?").get(s.register_id) || {}).code || ""
    }))
  } };
}

/** Payments received and paid out, for the end-of-day screen (by day, any register). */
function moneyMoves(db, q) {
  const from = text(q && q.from, 10);
  const to = text(q && q.to, 10);
  if (from && !validDate(from)) return fail(400, "The start date is not a date.");
  if (to && !validDate(to)) return fail(400, "The end date is not a date.");
  const lo = from ? new Date(Date.parse(from + "T00:00:00Z") - 86400000).toISOString() : "0000";
  const hi = to ? new Date(Date.parse(to + "T00:00:00Z") + 2 * 86400000).toISOString() : "9999";
  const rows = db.prepare(`
    SELECT e.*, c.name AS customer_name, r.code AS register_code FROM account_entries e
    JOIN customers c ON c.id = e.customer_id LEFT JOIN registers r ON r.id = e.register_id
    WHERE e.kind IN ('payment', 'payout') AND e.created_at >= ? AND e.created_at < ? ORDER BY e.id
  `).all(lo, hi);
  const moves = rows.filter((e) => { const d = localDay(e.created_at); return (!from || d >= from) && (!to || d <= to); })
    .map((e) => ({ ...entryOut(e), customer: e.customer_name, register: e.register_code || "" }));
  return { ok: true, status: 200, value: { moves } };
}

/** The day a charge made at `iso` is due, given the customer's terms. */
function dueDay(iso, termsDays) { return addDays(localDay(iso), termsDays); }

module.exports = {
  PAY_METHODS, dueDay,
  customerRow, customerKey, balanceCents, limitCents, balancesByCustomer,
  getPriceLevels, putPriceLevels, priceLevelFor, levelPrice,
  postEntry, chargeError,
  receivePayment, payoutCredit, adjust, saveTerms,
  getAccount, accountSummary, agingReport, statement, history, moneyMoves,
  // for tests
  openInvoices, ageEntries
};
