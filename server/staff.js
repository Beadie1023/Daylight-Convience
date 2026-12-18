/**
 * Staff: who can sign in, and what they may do.
 *
 * Nothing is ever deleted. "Remove" switches a person off so old sales and the
 * audit log still show their name. There must always be at least one active
 * manager. PINs are checked and hashed in auth.js and never sent back out.
 */

const { nowIso, addAudit } = require("./db");
const { checkPinRules, hashPin } = require("./auth");

const ROLES = ["manager", "cashier"];

function out(r) {
  return { id: r.id, name: r.name, role: r.role, hasPin: Boolean(r.pin_hash) };
}

function listStaff(db) {
  return db.prepare("SELECT * FROM staff WHERE active = 1 ORDER BY id").all().map(out);
}

function fail(status, error) {
  return { ok: false, status, error };
}

function audit(db, ctx, action, recordId, detail) {
  addAudit(db, {
    staffName: (ctx && ctx.actor) || null,
    action,
    tableName: "staff",
    recordId,
    detail
  });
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

function otherActiveManagers(db, exceptId) {
  return db.prepare("SELECT COUNT(*) AS c FROM staff WHERE active = 1 AND role = 'manager' AND id <> ?").get(exceptId).c;
}

function nameTaken(db, name, exceptId) {
  return Boolean(db.prepare(
    "SELECT 1 FROM staff WHERE active = 1 AND lower(name) = lower(?) AND id <> ?"
  ).get(name, exceptId));
}

function createStaff(db, input, ctx) {
  if (!input || typeof input !== "object") return fail(400, "Send the staff member as JSON.");
  const name = String(input.name == null ? "" : input.name).trim().slice(0, 80);
  const role = String(input.role || "cashier");
  if (!name) return fail(400, "Name is required.");
  if (!ROLES.includes(role)) return fail(400, "Role must be manager or cashier.");
  const pinError = checkPinRules(input.pin);
  if (pinError) return fail(400, pinError);
  return transaction(db, () => {
    if (nameTaken(db, name, 0)) return fail(409, "That name is already used.");
    const ts = nowIso();
    const h = hashPin(String(input.pin).trim());
    const info = db.prepare(`
      INSERT INTO staff (name, role, pin_hash, pin_salt, active, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, ?, ?)
    `).run(name, role, h.pin_hash, h.pin_salt, ts, ts);
    const id = Number(info.lastInsertRowid);
    audit(db, ctx, "staff added", id, { name, role });
    return { ok: true, status: 201, value: out(db.prepare("SELECT * FROM staff WHERE id = ?").get(id)) };
  });
}

// Change name, role and/or PIN. Send "pin" only when it should change.
function updateStaff(db, id, input, ctx) {
  if (!input || typeof input !== "object") return fail(400, "Send the staff member as JSON.");
  return transaction(db, () => {
    const row = db.prepare("SELECT * FROM staff WHERE id = ? AND active = 1").get(id);
    if (!row) return fail(404, "That staff member was not found.");
    const name = input.name === undefined ? row.name : String(input.name).trim().slice(0, 80);
    const role = input.role === undefined ? row.role : String(input.role);
    if (!name) return fail(400, "Name is required.");
    if (!ROLES.includes(role)) return fail(400, "Role must be manager or cashier.");
    if (nameTaken(db, name, id)) return fail(409, "That name is already used.");
    if (row.role === "manager" && role !== "manager" && otherActiveManagers(db, id) < 1) {
      return fail(409, "Keep at least one manager.");
    }
    const changes = {};
    if (name !== row.name) changes.name = [row.name, name];
    if (role !== row.role) changes.role = [row.role, role];
    let pinHash = row.pin_hash, pinSalt = row.pin_salt;
    const changingPin = input.pin !== undefined && input.pin !== null && String(input.pin) !== "";
    if (changingPin) {
      const pinError = checkPinRules(input.pin);
      if (pinError) return fail(400, pinError);
      const h = hashPin(String(input.pin).trim());
      pinHash = h.pin_hash; pinSalt = h.pin_salt;
      changes.pin = "changed"; // the PIN itself is never written anywhere
    }
    if (!Object.keys(changes).length) return { ok: true, status: 200, value: out(row) };
    db.prepare("UPDATE staff SET name = ?, role = ?, pin_hash = ?, pin_salt = ?, updated_at = ? WHERE id = ?")
      .run(name, role, pinHash, pinSalt, nowIso(), id);
    audit(db, ctx, "staff edited", id, changes);
    return {
      ok: true,
      status: 200,
      value: out(db.prepare("SELECT * FROM staff WHERE id = ?").get(id)),
      signOut: changingPin || role !== row.role
    };
  });
}

function removeStaff(db, id, ctx, { selfId } = {}) {
  return transaction(db, () => {
    const row = db.prepare("SELECT * FROM staff WHERE id = ? AND active = 1").get(id);
    if (!row) return fail(404, "That staff member was not found.");
    if (selfId && Number(selfId) === Number(id)) return fail(409, "You can't remove the account you're signed in with.");
    if (row.role === "manager" && otherActiveManagers(db, id) < 1) return fail(409, "Keep at least one manager.");
    db.prepare("UPDATE staff SET active = 0, updated_at = ? WHERE id = ?").run(nowIso(), id);
    audit(db, ctx, "staff removed", id, { name: row.name, role: row.role });
    return { ok: true, status: 200, value: { id, removed: true }, signOut: true };
  });
}

function hasUsableManager(db) {
  return Boolean(db.prepare(
    "SELECT 1 FROM staff WHERE active = 1 AND role = 'manager' AND pin_hash IS NOT NULL AND pin_hash <> ''"
  ).get());
}

// Used by the command-line tool when the only manager forgets their PIN.
function resetPinByName(db, name, pin) {
  const pinError = checkPinRules(pin);
  if (pinError) return fail(400, pinError);
  return transaction(db, () => {
    const row = db.prepare("SELECT * FROM staff WHERE active = 1 AND lower(name) = lower(?)").get(String(name).trim());
    if (!row) return fail(404, `No active staff member named "${name}".`);
    const h = hashPin(String(pin).trim());
    db.prepare("UPDATE staff SET pin_hash = ?, pin_salt = ?, updated_at = ? WHERE id = ?").run(h.pin_hash, h.pin_salt, nowIso(), row.id);
    audit(db, { actor: "command line" }, "pin reset", row.id, { name: row.name });
    return { ok: true, status: 200, value: out(row), staffId: row.id };
  });
}

module.exports = { listStaff, createStaff, updateStaff, removeStaff, hasUsableManager, resetPinByName, ROLES };
