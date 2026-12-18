/**
 * Shifts and the cash drawer.
 *
 * Each register has its own drawer. A shift starts when someone counts the starting float
 * and opens the drawer, and ends when the cash is counted and the drawer is closed.
 *
 * - A register can have only ONE open drawer (the database refuses a second one).
 * - "Expected cash" is never typed in or kept by the till. The server works it out from the
 *   database every time: float + cash sales + cash taken on layaways + paid in
 *   - cash refunds (returns, voids, cancelled layaways) - paid out.
 *   Only this register's money counts, and only money that moved while the drawer was open.
 * - Paid in, paid out and "no sale" openings are saved as drawer events. Nothing is deleted.
 * - Closing records what was counted and the difference. A difference of $5 or more needs a note.
 * - Every step is audited. Sending the same request twice (clientRef) is safe.
 */

const { nowIso, addAudit, resolveRegister } = require("./db");
const tax = require("./tax");

const { toCents, toDollars } = tax;
const NOTE_LIMIT_CENTS = 500;
const MAX_CENTS = 10000000000; // $100 million: far beyond any real drawer, stops nonsense input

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

// A money amount typed by a person, as whole cents. Returns null if it is not a usable amount.
function cents(v) {
  if (v === "" || v == null) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > MAX_CENTS / 100) return null;
  return toCents(n);
}

/**
 * The cash that moved through one register between two moments, in cents.
 * It follows the same rules as the end-of-day report, so the two always agree.
 */
function cashNetCents(db, reg, fromIso, toIso) {
  const one = (sql, ...args) => db.prepare(sql).get(...args).c || 0;
  const win = (col) => `${col} >= ? AND ${col} <= ?`;
  // Cash taken on sales. (Payments flagged "earlier" belong to a layaway and were counted when paid.)
  const sales = one(`SELECT SUM(p.amount_cents) AS c FROM payments p JOIN sales s ON s.id = p.sale_id
    WHERE p.method = 'Cash' AND p.earlier = 0 AND s.register_id = ? AND ${win("s.at")}`, reg.id, fromIso, toIso);
  const layIn = one(`SELECT SUM(amount_cents) AS c FROM layaway_payments
    WHERE method = 'Cash' AND register_id = ? AND ${win("created_at")}`, reg.id, fromIso, toIso);
  const layOut = one(`SELECT SUM(cp.amount_cents) AS c FROM layaway_cancel_payments cp JOIN layaway_cancels c ON c.id = cp.cancel_id
    WHERE cp.method = 'Cash' AND c.register_id = ? AND ${win("c.created_at")}`, reg.id, fromIso, toIso);
  const returns = one(`SELECT SUM(rp.amount_cents) AS c FROM return_payments rp JOIN returns r ON r.id = rp.return_id
    WHERE rp.method = 'Cash' AND r.register_id = ? AND ${win("r.created_at")}`, reg.id, fromIso, toIso);
  const voids = one(`SELECT SUM(p.amount_cents) AS c FROM payments p JOIN sales s ON s.id = p.sale_id
    WHERE p.method = 'Cash' AND s.voided = 1 AND lower(s.void_register) = lower(?) AND ${win("s.voided_at")}`, reg.code, fromIso, toIso);
  // Money taken from customers paying off their charge accounts, and store credit paid back to them in cash.
  const acctIn = one(`SELECT SUM(-amount_cents) AS c FROM account_entries
    WHERE kind = 'payment' AND method = 'Cash' AND register_id = ? AND ${win("created_at")}`, reg.id, fromIso, toIso);
  const acctOut = one(`SELECT SUM(amount_cents) AS c FROM account_entries
    WHERE kind = 'payout' AND method = 'Cash' AND register_id = ? AND ${win("created_at")}`, reg.id, fromIso, toIso);
  return sales + layIn + acctIn - layOut - returns - voids - acctOut;
}

function eventsOf(db, shiftId) {
  return db.prepare("SELECT * FROM drawer_events WHERE shift_id = ? ORDER BY id").all(shiftId);
}

function shiftOut(db, row, mineRegisterId) {
  const reg = db.prepare("SELECT id, code FROM registers WHERE id = ?").get(row.register_id);
  const events = eventsOf(db, row.id);
  const moves = events.filter((e) => e.kind === "in" || e.kind === "out").map((e) => ({
    at: e.created_at, by: e.staff_name || "", amount: toDollars(e.kind === "out" ? -e.amount_cents : e.amount_cents), reason: e.reason || ""
  }));
  const noSales = events.filter((e) => e.kind === "no_sale").length;
  const sales = cashNetCents(db, reg, row.opened_at, row.closed_at || nowIso());
  const inn = events.filter((e) => e.kind === "in").reduce((a, e) => a + e.amount_cents, 0);
  const out = events.filter((e) => e.kind === "out").reduce((a, e) => a + e.amount_cents, 0);
  const expectedLive = row.open_cents + sales + inn - out;
  const closed = row.closed_at != null;
  return {
    id: String(row.id),
    register: reg.code,
    // true when this is the drawer of the register that is asking
    mine: mineRegisterId === undefined ? undefined : row.register_id === mineRegisterId,
    openedAt: row.opened_at,
    openedBy: row.opened_by || "",
    float: toDollars(row.open_cents),
    moves,
    noSales,
    // What the server worked out. For a closed drawer this is the figure saved when it was closed.
    sales: toDollars(sales),
    inn: toDollars(inn),
    out: toDollars(out),
    expected: toDollars(closed ? row.expected_cents : expectedLive),
    ...(closed ? {
      closedAt: row.closed_at,
      closedBy: row.closed_by || "",
      counted: toDollars(row.close_cents),
      diff: toDollars(row.diff_cents),
      note: row.note || ""
    } : {})
  };
}

function listShifts(db, { limit, register } = {}) {
  const mineId = register === undefined ? undefined : resolveRegister(db, register).id;
  const n = Math.min(200, Math.max(1, Math.floor(Number(limit)) || 60));
  // Every open drawer, plus the most recent closed ones, newest first.
  const open = db.prepare("SELECT * FROM shifts WHERE closed_at IS NULL ORDER BY id DESC").all();
  const closed = db.prepare("SELECT * FROM shifts WHERE closed_at IS NOT NULL ORDER BY id DESC LIMIT ?").all(n);
  return [...open, ...closed].map((r) => shiftOut(db, r, mineId));
}

function openShift(db, input, ctx) {
  const floatC = cents(input && input.float);
  if (floatC === null) return fail(400, "Enter the starting float (0 is fine).");
  const ref = text(input && input.clientRef, 80) || null;
  return transaction(db, () => {
    if (ref) {
      const again = db.prepare("SELECT * FROM shifts WHERE client_ref = ?").get(ref);
      if (again) return { ok: true, status: 200, duplicate: true, value: { shift: shiftOut(db, again) } };
    }
    const reg = resolveRegister(db, ctx && ctx.register);
    const open = db.prepare("SELECT id FROM shifts WHERE register_id = ? AND closed_at IS NULL").get(reg.id);
    if (open) return fail(409, `The drawer on ${reg.code} is already open.`);
    const by = text(ctx && ctx.actor, 80) || "Staff";
    const ts = nowIso();
    const r = db.prepare(`INSERT INTO shifts (register_id, staff_id, opened_at, open_cents, opened_by, client_ref, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(reg.id, (ctx && ctx.staffId) || null, ts, floatC, by, ref, ts, ts);
    const id = Number(r.lastInsertRowid);
    db.prepare("INSERT INTO drawer_events (register_id, staff_id, shift_id, kind, amount_cents, staff_name, created_at) VALUES (?, ?, ?, 'open', ?, ?, ?)")
      .run(reg.id, (ctx && ctx.staffId) || null, id, floatC, by, ts);
    addAudit(db, { staffId: (ctx && ctx.staffId) || null, staffName: by, registerId: reg.id, action: "drawer opened", tableName: "shifts", recordId: String(id), detail: { float_cents: floatC } });
    return { ok: true, status: 201, value: { shift: shiftOut(db, db.prepare("SELECT * FROM shifts WHERE id = ?").get(id)) } };
  });
}

// The drawer a request is allowed to work on: open, and on the register that is asking.
function ownOpenShift(db, id, ctx) {
  const row = db.prepare("SELECT * FROM shifts WHERE id = ?").get(Number(id));
  if (!row) return { error: fail(404, "That drawer shift was not found.") };
  const reg = resolveRegister(db, ctx && ctx.register);
  if (row.register_id !== reg.id) return { error: fail(409, "That drawer belongs to another register.") };
  if (row.closed_at) return { error: fail(409, "That drawer is already closed.") };
  return { row, reg };
}

function addMove(db, id, input, ctx) {
  const amountC = cents(input && input.amount);
  if (amountC === null || amountC <= 0) return fail(400, "Enter an amount above 0.");
  const kind = input && input.kind === "in" ? "in" : input && input.kind === "out" ? "out" : null;
  if (!kind) return fail(400, "Choose paid in or paid out.");
  const reason = text(input && input.reason, 200);
  const ref = text(input && input.clientRef, 80);
  return transaction(db, () => {
    const found = ownOpenShift(db, id, ctx);
    if (found.error) return found.error;
    const by = text(ctx && ctx.actor, 80) || "Staff";
    if (ref && db.prepare("SELECT 1 FROM drawer_events WHERE client_ref = ?").get(ref)) {
      return { ok: true, status: 200, duplicate: true, value: { shift: shiftOut(db, found.row) } };
    }
    if (kind === "out") {
      const now = shiftOut(db, found.row);
      if (amountC > toCents(now.expected)) return fail(409, `The drawer should only hold $${now.expected.toFixed(2)}. That is not enough to pay out $${(amountC / 100).toFixed(2)}.`);
    }
    db.prepare("INSERT INTO drawer_events (register_id, staff_id, shift_id, kind, amount_cents, staff_name, reason, client_ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(found.reg.id, (ctx && ctx.staffId) || null, found.row.id, kind, amountC, by, reason, ref || null, nowIso());
    addAudit(db, { staffId: (ctx && ctx.staffId) || null, staffName: by, registerId: found.reg.id, action: kind === "out" ? "drawer paid out" : "drawer paid in", tableName: "shifts", recordId: String(found.row.id), detail: { amount_cents: amountC, reason } });
    return { ok: true, status: 201, value: { shift: shiftOut(db, found.row) } };
  });
}

function noSale(db, id, reason, ctx) {
  const why = text(reason, 200);
  return transaction(db, () => {
    const found = ownOpenShift(db, id, ctx);
    if (found.error) return found.error;
    const by = text(ctx && ctx.actor, 80) || "Staff";
    db.prepare("INSERT INTO drawer_events (register_id, staff_id, shift_id, kind, amount_cents, staff_name, reason, created_at) VALUES (?, ?, ?, 'no_sale', 0, ?, ?, ?)")
      .run(found.reg.id, (ctx && ctx.staffId) || null, found.row.id, by, why, nowIso());
    addAudit(db, { staffId: (ctx && ctx.staffId) || null, staffName: by, registerId: found.reg.id, action: "drawer opened (no sale)", tableName: "shifts", recordId: String(found.row.id), detail: { reason: why } });
    return { ok: true, status: 201, value: { shift: shiftOut(db, found.row) } };
  });
}

function closeShift(db, id, input, ctx) {
  const countedC = cents(input && input.counted);
  if (countedC === null) return fail(400, "Enter the cash counted.");
  const note = text(input && input.note, 300);
  return transaction(db, () => {
    const found = ownOpenShift(db, id, ctx);
    if (found.error) return found.error;
    const ts = nowIso();
    const row = found.row;
    const expectedC = toCents(shiftOut(db, { ...row, closed_at: null }).expected);
    const diffC = countedC - expectedC;
    if (Math.abs(diffC) >= NOTE_LIMIT_CENTS && !note) {
      return fail(400, "The difference is $5 or more. Please add a note explaining it.", { expected: toDollars(expectedC) });
    }
    const by = text(ctx && ctx.actor, 80) || "Staff";
    // The money counted is frozen at this moment: later corrections never rewrite a closed drawer.
    db.prepare(`UPDATE shifts SET closed_at = ?, close_cents = ?, expected_cents = ?, diff_cents = ?, note = ?, closed_by = ?, updated_at = ? WHERE id = ?`)
      .run(ts, countedC, expectedC, diffC, note, by, ts, row.id);
    db.prepare("INSERT INTO drawer_events (register_id, staff_id, shift_id, kind, amount_cents, staff_name, reason, created_at) VALUES (?, ?, ?, 'close', ?, ?, ?, ?)")
      .run(found.reg.id, (ctx && ctx.staffId) || null, row.id, countedC, by, note, ts);
    addAudit(db, { staffId: (ctx && ctx.staffId) || null, staffName: by, registerId: found.reg.id, action: "drawer closed", tableName: "shifts", recordId: String(row.id),
      detail: { expected_cents: expectedC, counted_cents: countedC, diff_cents: diffC, note } });
    return { ok: true, status: 200, value: { shift: shiftOut(db, db.prepare("SELECT * FROM shifts WHERE id = ?").get(row.id)) } };
  });
}

module.exports = { listShifts, openShift, addMove, noSale, closeShift, cashNetCents };
