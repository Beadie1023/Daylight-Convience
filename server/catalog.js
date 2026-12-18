/**
 * Items and customers: reading them for the till screens, and saving changes.
 *
 * Rules this file follows:
 * - Money is whole cents in the database; the till screens use dollars, so the
 *   conversion happens here and nowhere else.
 * - Nothing is ever deleted. "Remove" switches an item off (active = 0); it
 *   simply stops appearing.
 * - Every row has a version number. A register must send the version it last
 *   saw; if someone else saved first the change is refused (HTTP 409) instead
 *   of silently overwriting their work.
 * - Every change writes one line to the audit log: who, which register, what.
 * - Each change and its audit line are saved together or not at all.
 */

const { centsToDollars, dollarsToCents } = require("./money");
const { nowIso, addAudit } = require("./db");
const accounts = require("./accounts");
const { getSettings } = require("./settings");

function productOut(r) {
  return {
    sku: r.sku,
    barcode: r.barcode || "",
    alt: r.alt || "",
    name: r.name,
    desc: r.description || "",
    category: r.category || "",
    stock: r.stock,
    cost: centsToDollars(r.cost_cents),
    price: centsToDollars(r.price_cents),
    unit: r.unit || "",
    noTrack: Boolean(r.no_track),
    exempt: Boolean(r.tax_exempt),
    // "standard", "zero", "exempt", or one of the shop's own classes (see Settings).
    taxClass: r.tax_class || (r.tax_exempt ? "exempt" : "standard"),
    version: r.version
  };
}

// `balanceCents` is what the customer owes (negative = store credit). The list passes every balance in one query.
function customerOut(r, balanceCents) {
  return {
    // Keep the id the old till gave this customer, so old sales still match.
    id: r.external_id || "s" + r.id,
    name: r.name,
    phone: r.phone || "",
    bin: r.tax_id || "",
    notes: r.notes || "",
    email: r.email || "",
    address: r.address || "",
    priceLevel: r.price_level || "",
    account: {
      enabled: Boolean(r.account_enabled),
      limit: centsToDollars(r.credit_limit_cents || 0),
      termsDays: r.terms_days == null ? 30 : r.terms_days,
      balance: centsToDollars(balanceCents || 0)
    },
    version: r.version
  };
}

function listProducts(db) {
  return db.prepare("SELECT * FROM products WHERE active = 1 ORDER BY id").all().map(productOut);
}

function listCustomers(db) {
  const balances = accounts.balancesByCustomer(db);
  return db.prepare("SELECT * FROM customers WHERE active = 1 ORDER BY id").all().map((r) => customerOut(r, balances.get(r.id) || 0));
}

// ---- helpers -------------------------------------------------------------

function fail(status, error, extra) {
  return { ok: false, status, error, ...(extra || {}) };
}

function text(v, max) {
  return String(v == null ? "" : v).trim().slice(0, max);
}

function who(ctx) {
  ctx = ctx || {};
  return { staffName: ctx.actor || null, registerCode: ctx.register || null };
}

function audit(db, ctx, action, tableName, recordId, detail) {
  const { staffName, registerCode } = who(ctx);
  let registerId = null;
  if (registerCode) {
    const reg = db.prepare("SELECT id FROM registers WHERE code = ? OR prefix = ?").get(registerCode, registerCode);
    registerId = reg ? reg.id : null;
  }
  addAudit(db, {
    staffName,
    registerId,
    action,
    tableName,
    recordId,
    detail: registerCode && !registerId ? { register: registerCode, ...detail } : detail
  });
}

function inTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    if (result && result.ok === false) {
      db.exec("ROLLBACK");
    } else {
      db.exec("COMMIT");
    }
    return result;
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    throw err;
  }
}

function numberField(value, label, { min = 0 } = {}) {
  const n = Number(value);
  if (value === "" || value === null || value === undefined || !Number.isFinite(n)) {
    return { error: `${label} must be a number.` };
  }
  if (n < min) return { error: `${label} cannot be below ${min}.` };
  return { value: n };
}

// Check and clean up an item sent by a register.
function cleanProduct(input) {
  if (!input || typeof input !== "object") return { error: "Send the item as JSON." };
  const sku = text(input.sku, 60);
  const name = text(input.name, 200);
  if (!sku) return { error: "Item number (SKU) is required." };
  if (!name) return { error: "Item name is required." };
  const stock = numberField(input.stock ?? 0, "On hand");
  if (stock.error) return stock;
  const cost = numberField(input.cost ?? 0, "Cost");
  if (cost.error) return cost;
  const price = numberField(input.price ?? 0, "Price");
  if (price.error) return price;
  // `taxClass` wins. Older registers only send `exempt`, which means the "exempt" class.
  const taxClass = text(input.taxClass, 24) || (input.exempt ? "exempt" : "standard");
  return {
    value: {
      sku,
      name,
      barcode: text(input.barcode, 60),
      alt: text(input.alt, 300),
      description: text(input.desc, 500),
      category: text(input.category, 80),
      unit: text(input.unit, 8),
      stock: stock.value,
      costCents: dollarsToCents(cost.value),
      priceCents: dollarsToCents(price.value),
      noTrack: input.noTrack ? 1 : 0,
      taxClass,
      // Kept in step with the class: 1 only for "exempt". Older code and reports read this column.
      taxExempt: taxClass === "exempt" ? 1 : 0
    }
  };
}

// An item's tax class must be a built-in one or one the shop has defined in Settings.
function taxClassError(db, taxClass) {
  if (["standard", "zero", "exempt"].includes(taxClass)) return null;
  const known = (getSettings(db).taxClasses || []).some((c) => c.id === taxClass);
  return known ? null : `The tax class "${taxClass}" does not exist. Add it in Settings first.`;
}

function barcodeTaken(db, barcode, exceptSku) {
  if (!barcode) return false;
  const row = db.prepare(
    "SELECT sku FROM products WHERE barcode = ? AND active = 1 AND sku <> ? LIMIT 1"
  ).get(barcode, exceptSku || "");
  return Boolean(row);
}

// ---- items ---------------------------------------------------------------

function createProduct(db, input, ctx) {
  const c = cleanProduct(input);
  if (c.error) return fail(400, c.error);
  const v = c.value;
  const classErr = taxClassError(db, v.taxClass);
  if (classErr) return fail(400, classErr);
  return inTransaction(db, () => {
    const existing = db.prepare("SELECT active FROM products WHERE sku = ?").get(v.sku);
    if (existing) {
      return fail(409, existing.active
        ? `Item ${v.sku} already exists. Edit that item instead.`
        : `Item ${v.sku} exists but has been removed. Ask the manager to bring it back.`);
    }
    if (barcodeTaken(db, v.barcode, v.sku)) return fail(409, "That barcode is already used by another item.");
    const ts = nowIso();
    db.prepare(`
      INSERT INTO products (sku, barcode, alt, name, description, category, stock, cost_cents, price_cents,
        unit, no_track, tax_exempt, tax_class, active, version, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
    `).run(v.sku, v.barcode, v.alt, v.name, v.description, v.category, v.stock, v.costCents,
      v.priceCents, v.unit, v.noTrack, v.taxExempt, v.taxClass, ts, ts);
    audit(db, ctx, "item added", "products", v.sku, { name: v.name, price_cents: v.priceCents, stock: v.stock });
    return { ok: true, status: 201, value: productOut(db.prepare("SELECT * FROM products WHERE sku = ?").get(v.sku)) };
  });
}

const PRODUCT_FIELDS = [
  ["name", "name"], ["barcode", "barcode"], ["alt", "alt"], ["description", "description"],
  ["category", "category"], ["unit", "unit"], ["stock", "stock"], ["costCents", "cost_cents"],
  ["priceCents", "price_cents"], ["noTrack", "no_track"], ["taxExempt", "tax_exempt"], ["taxClass", "tax_class"]
];

function updateProduct(db, sku, input, expectedVersion, ctx) {
  const c = cleanProduct({ ...(input || {}), sku });
  if (c.error) return fail(400, c.error);
  const v = c.value;
  const classErr = taxClassError(db, v.taxClass);
  if (classErr) return fail(400, classErr);
  const ver = Number(expectedVersion);
  if (!Number.isInteger(ver)) return fail(400, "Send the version you last saw (reload the list and try again).");
  return inTransaction(db, () => {
    const row = db.prepare("SELECT * FROM products WHERE sku = ? AND active = 1").get(sku);
    if (!row) return fail(404, `Item ${sku} was not found.`);
    if (row.version !== ver) {
      return fail(409, "Someone else changed this item first. Reload and try again.", { current: productOut(row) });
    }
    if (barcodeTaken(db, v.barcode, sku)) return fail(409, "That barcode is already used by another item.");
    const changes = {};
    PRODUCT_FIELDS.forEach(([key, col]) => {
      if (row[col] !== v[key]) changes[col] = [row[col], v[key]];
    });
    if (!Object.keys(changes).length) {
      return { ok: true, status: 200, value: productOut(row) };
    }
    db.prepare(`
      UPDATE products SET name = ?, barcode = ?, alt = ?, description = ?, category = ?, unit = ?, stock = ?,
        cost_cents = ?, price_cents = ?, no_track = ?, tax_exempt = ?, tax_class = ?, version = version + 1, updated_at = ?
      WHERE sku = ? AND version = ?
    `).run(v.name, v.barcode, v.alt, v.description, v.category, v.unit, v.stock, v.costCents,
      v.priceCents, v.noTrack, v.taxExempt, v.taxClass, nowIso(), sku, ver);
    audit(db, ctx, "item edited", "products", sku, changes);
    return { ok: true, status: 200, value: productOut(db.prepare("SELECT * FROM products WHERE sku = ?").get(sku)) };
  });
}

// "Delete" switches the item off. The row, its history and old receipts stay.
function deactivateProduct(db, sku, expectedVersion, ctx) {
  const ver = Number(expectedVersion);
  if (!Number.isInteger(ver)) return fail(400, "Send the version you last saw (reload the list and try again).");
  return inTransaction(db, () => {
    const row = db.prepare("SELECT * FROM products WHERE sku = ? AND active = 1").get(sku);
    if (!row) return fail(404, `Item ${sku} was not found.`);
    if (row.version !== ver) {
      return fail(409, "Someone else changed this item first. Reload and try again.", { current: productOut(row) });
    }
    db.prepare("UPDATE products SET active = 0, version = version + 1, updated_at = ? WHERE sku = ?").run(nowIso(), sku);
    audit(db, ctx, "item removed", "products", sku, { name: row.name, stock: row.stock });
    return { ok: true, status: 200, value: { sku, removed: true } };
  });
}

// ---- customers -----------------------------------------------------------

function cleanCustomer(input) {
  if (!input || typeof input !== "object") return { error: "Send the customer as JSON." };
  const name = text(input.name, 200);
  if (!name) return { error: "Customer name is required." };
  return {
    value: {
      name,
      phone: text(input.phone, 60),
      taxId: text(input.bin ?? input.taxId, 40),
      notes: text(input.notes, 500),
      email: input.email === undefined ? undefined : text(input.email, 200),
      address: input.address === undefined ? undefined : text(input.address, 300)
    }
  };
}

function findCustomerRow(db, id) {
  const sid = String(id);
  let row = db.prepare("SELECT * FROM customers WHERE external_id = ? AND active = 1").get(sid);
  if (!row) {
    const m = /^s(\d+)$/.exec(sid);
    if (m) row = db.prepare("SELECT * FROM customers WHERE id = ? AND external_id IS NULL AND active = 1").get(Number(m[1]));
  }
  return row;
}

function createCustomer(db, input, ctx) {
  const c = cleanCustomer(input);
  if (c.error) return fail(400, c.error);
  const v = c.value;
  return inTransaction(db, () => {
    const ts = nowIso();
    const info = db.prepare(`
      INSERT INTO customers (external_id, name, phone, tax_id, notes, email, address, active, version, created_at, updated_at)
      VALUES (NULL, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
    `).run(v.name, v.phone, v.taxId, v.notes, v.email || "", v.address || "", ts, ts);
    const id = Number(info.lastInsertRowid);
    audit(db, ctx, "customer added", "customers", "s" + id, { name: v.name });
    return { ok: true, status: 201, value: customerOut(db.prepare("SELECT * FROM customers WHERE id = ?").get(id), 0) };
  });
}

function updateCustomer(db, id, input, expectedVersion, ctx) {
  if (String(id) === "c1") return fail(400, "The Walk-in customer cannot be edited.");
  const c = cleanCustomer(input);
  if (c.error) return fail(400, c.error);
  const v = c.value;
  const ver = Number(expectedVersion);
  if (!Number.isInteger(ver)) return fail(400, "Send the version you last saw (reload the list and try again).");
  return inTransaction(db, () => {
    const row = findCustomerRow(db, id);
    if (!row) return fail(404, "That customer was not found on the server.");
    if (row.version !== ver) {
      return fail(409, "Someone else changed this customer first. Reload and try again.", { current: customerOut(row, accounts.balanceCents(db, row.id)) });
    }
    const next = {
      name: v.name,
      phone: v.phone,
      tax_id: v.taxId,
      notes: v.notes,
      email: v.email === undefined ? row.email : v.email,
      address: v.address === undefined ? row.address : v.address
    };
    const changes = {};
    Object.keys(next).forEach((col) => {
      if ((row[col] || "") !== next[col]) changes[col] = [row[col] || "", next[col]];
    });
    if (!Object.keys(changes).length) return { ok: true, status: 200, value: customerOut(row, accounts.balanceCents(db, row.id)) };
    db.prepare(`
      UPDATE customers SET name = ?, phone = ?, tax_id = ?, notes = ?, email = ?, address = ?,
        version = version + 1, updated_at = ? WHERE id = ? AND version = ?
    `).run(next.name, next.phone, next.tax_id, next.notes, next.email, next.address, nowIso(), row.id, ver);
    audit(db, ctx, "customer edited", "customers", id, changes);
    return { ok: true, status: 200, value: customerOut(db.prepare("SELECT * FROM customers WHERE id = ?").get(row.id), accounts.balanceCents(db, row.id)) };
  });
}

module.exports = {
  findCustomerRow, customerOut, productOut,
  listProducts, listCustomers,
  createProduct, updateProduct, deactivateProduct,
  createCustomer, updateCustomer
};
