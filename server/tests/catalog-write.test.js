const { test } = require("node:test");
const assert = require("node:assert/strict");
const { importBackup } = require("../import");
const { fakeHardwareBackup, withServer } = require("./helpers");

function call(base, method, path, body, headers = {}) {
  return fetch(`${base}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
}

const newItem = { sku: "TEST-1", name: "Test Widget", barcode: "999000111", category: "Hardware", stock: 5, cost: 1.25, price: 2.5, unit: "", desc: "", alt: "", noTrack: false };

test("add an item: stored in cents, version 1, audited with who and which register", async () => {
  await withServer(async ({ db, base }) => {
    const r = await call(base, "POST", "/api/products", newItem, { "X-Actor": encodeURIComponent("Dana Q"), "X-Register": "R1" });
    assert.equal(r.status, 201);
    assert.equal(r.body.value.price, 2.5);
    assert.equal(r.body.value.version, 1);
    const row = db.prepare("SELECT * FROM products WHERE sku = 'TEST-1'").get();
    assert.equal(row.price_cents, 250);
    assert.equal(row.cost_cents, 125);
    const log = db.prepare("SELECT * FROM audit_log WHERE action = 'item added'").get();
    assert.equal(log.staff_name, "Dana Q");
    assert.equal(log.register_id, db.prepare("SELECT id FROM registers WHERE code = 'R1'").get().id);
    assert.equal(log.record_id, "TEST-1");
  });
});

test("add rejects duplicates, duplicate barcodes and bad numbers; nothing is saved", async () => {
  await withServer(async ({ db, base }) => {
    assert.equal((await call(base, "POST", "/api/products", newItem)).status, 201);
    assert.equal((await call(base, "POST", "/api/products", newItem)).status, 409);
    assert.equal((await call(base, "POST", "/api/products", { ...newItem, sku: "TEST-2" })).status, 409, "same barcode");
    assert.equal((await call(base, "POST", "/api/products", { ...newItem, sku: "TEST-3", barcode: "", price: -1 })).status, 400);
    assert.equal((await call(base, "POST", "/api/products", { ...newItem, sku: "TEST-3", barcode: "", name: " " })).status, 400);
    assert.equal((await call(base, "POST", "/api/products", { ...newItem, sku: "TEST-3", barcode: "", price: "abc" })).status, 400);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM products").get().c, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'item added'").get().c, 1);
  });
});

test("edit an item: version goes up and the audit line records what changed", async () => {
  await withServer(async ({ db, base }) => {
    await call(base, "POST", "/api/products", newItem);
    const r = await call(base, "PUT", "/api/products/TEST-1", { version: 1, product: { ...newItem, price: 3.99, stock: 7 } });
    assert.equal(r.status, 200);
    assert.equal(r.body.value.version, 2);
    assert.equal(r.body.value.price, 3.99);
    assert.equal(db.prepare("SELECT price_cents FROM products WHERE sku = 'TEST-1'").get().price_cents, 399);
    const detail = JSON.parse(db.prepare("SELECT detail FROM audit_log WHERE action = 'item edited'").get().detail);
    assert.deepEqual(detail.price_cents, [250, 399]);
    assert.deepEqual(detail.stock, [5, 7]);
  });
});

test("two registers editing the same item: the second save is refused, not overwritten", async () => {
  await withServer(async ({ db, base }) => {
    await call(base, "POST", "/api/products", newItem);
    const a = await call(base, "PUT", "/api/products/TEST-1", { version: 1, product: { ...newItem, price: 5 } });
    const b = await call(base, "PUT", "/api/products/TEST-1", { version: 1, product: { ...newItem, price: 9 } });
    assert.equal(a.status, 200);
    assert.equal(b.status, 409);
    assert.equal(b.body.current.price, 5, "the answer shows the newer saved copy");
    assert.equal(db.prepare("SELECT price_cents FROM products WHERE sku = 'TEST-1'").get().price_cents, 500);
    // and it works again with the fresh version
    const c = await call(base, "PUT", "/api/products/TEST-1", { version: 2, product: { ...newItem, price: 9 } });
    assert.equal(c.status, 200);
  });
});

test("an edit with no real change does not bump the version or add noise to the audit log", async () => {
  await withServer(async ({ db, base }) => {
    await call(base, "POST", "/api/products", newItem);
    const r = await call(base, "PUT", "/api/products/TEST-1", { version: 1, product: newItem });
    assert.equal(r.body.value.version, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'item edited'").get().c, 0);
  });
});

test("remove switches an item off: gone from the list, row kept, SKU cannot be silently reused", async () => {
  await withServer(async ({ db, base }) => {
    await call(base, "POST", "/api/products", newItem);
    assert.equal((await call(base, "POST", "/api/products/TEST-1/remove", { version: 99 })).status, 409);
    assert.equal((await call(base, "POST", "/api/products/TEST-1/remove", { version: 1 })).status, 200);
    const list = await (await fetch(`${base}/api/products`)).json();
    assert.equal(list.products.length, 0);
    assert.equal(db.prepare("SELECT active FROM products WHERE sku = 'TEST-1'").get().active, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'item removed'").get().c, 1);
    assert.equal((await call(base, "POST", "/api/products", newItem)).status, 409);
    assert.equal((await call(base, "PUT", "/api/products/TEST-1", { version: 2, product: newItem })).status, 404);
  });
});

test("SKUs with odd characters work in the address", async () => {
  await withServer(async ({ base }) => {
    const odd = { ...newItem, sku: "A/B 1#2", barcode: "" };
    assert.equal((await call(base, "POST", "/api/products", odd)).status, 201);
    const r = await call(base, "PUT", `/api/products/${encodeURIComponent("A/B 1#2")}`, { version: 1, product: { ...odd, price: 4 } });
    assert.equal(r.status, 200);
  });
});

test("customers: add, edit with versions, old till ids still work, Walk-in is protected", async () => {
  await withServer(async ({ db, base }) => {
    const backup = fakeHardwareBackup();
    backup.customers = backup.customers.map((c, i) => ({ ...c, id: `q${i + 1}` })); // the old till gave them ids
    importBackup(db, backup);
    const created = await call(base, "POST", "/api/customers", { name: "New Person", phone: "555-1", bin: "1234567890", notes: "n" });
    assert.equal(created.status, 201);
    assert.match(created.body.value.id, /^s\d+$/);
    const id = created.body.value.id;
    const ok = await call(base, "PUT", `/api/customers/${id}`, { version: 1, customer: { name: "New Person", phone: "555-2", bin: "1234567890", notes: "n" } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.value.phone, "555-2");
    assert.equal((await call(base, "PUT", `/api/customers/${id}`, { version: 1, customer: { name: "Stale", phone: "", bin: "", notes: "" } })).status, 409);
    // a customer that came from the old till is found by its old id
    const old = (await (await fetch(`${base}/api/customers`)).json()).customers.find((c) => c.id.startsWith("q"));
    const edit = await call(base, "PUT", `/api/customers/${old.id}`, { version: old.version, customer: { ...old, notes: "changed" } });
    assert.equal(edit.status, 200);
    assert.equal(edit.body.value.id, old.id);
    assert.equal((await call(base, "PUT", "/api/customers/c1", { version: 1, customer: { name: "X" } })).status, 400);
    assert.equal((await call(base, "POST", "/api/customers", { name: "" })).status, 400);
    assert.ok(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action LIKE 'customer %'").get().c >= 3);
  });
});

test("a database from before row versions upgrades without losing rows", async () => {
  const { openDatabase, MIGRATIONS } = require("../db");
  const { DatabaseSync } = require("node:sqlite");
  const { tempDbPath } = require("./helpers");
  const file = tempDbPath();
  const first = openDatabase(file);
  importBackup(first, fakeHardwareBackup());
  first.close();
  const raw = new DatabaseSync(file);
  raw.exec("ALTER TABLE products DROP COLUMN tax_class; ALTER TABLE sale_lines DROP COLUMN tax_class; DROP INDEX idx_purchases_receiving; ALTER TABLE purchases DROP COLUMN receiving_id; ALTER TABLE receiving DROP COLUMN purchase_number; DROP TABLE vat_filings; DROP TABLE account_entries; ALTER TABLE customers DROP COLUMN account_enabled; ALTER TABLE customers DROP COLUMN credit_limit_cents; ALTER TABLE customers DROP COLUMN terms_days; ALTER TABLE customers DROP COLUMN price_level; DROP TABLE stock_movements; DROP INDEX idx_receiving_client_ref; DROP INDEX idx_stock_counts_client_ref; DROP INDEX idx_stock_counts_one_open; ALTER TABLE receiving DROP COLUMN client_ref; ALTER TABLE receiving DROP COLUMN staff_name; ALTER TABLE receiving DROP COLUMN total_cents; ALTER TABLE stock_counts DROP COLUMN client_ref; ALTER TABLE stock_counts DROP COLUMN staff_name; DROP TABLE receipt_reservations; ALTER TABLE sales DROP COLUMN offline; DROP INDEX idx_drawer_events_client_ref; DROP INDEX idx_drawer_events_shift; ALTER TABLE drawer_events DROP COLUMN staff_name; ALTER TABLE drawer_events DROP COLUMN reason; ALTER TABLE drawer_events DROP COLUMN client_ref; DROP INDEX idx_shifts_client_ref; DROP INDEX idx_shifts_one_open; ALTER TABLE shifts DROP COLUMN opened_by; ALTER TABLE shifts DROP COLUMN closed_by; ALTER TABLE shifts DROP COLUMN diff_cents; ALTER TABLE shifts DROP COLUMN note; ALTER TABLE shifts DROP COLUMN client_ref; ALTER TABLE products DROP COLUMN version; ALTER TABLE customers DROP COLUMN version; DROP TABLE layaway_cancel_payments; DROP TABLE layaway_cancels; DROP TABLE layaway_payments; DROP INDEX idx_layaways_client_ref; ALTER TABLE layaways DROP COLUMN client_ref; ALTER TABLE layaways DROP COLUMN staff_name; ALTER TABLE layaways DROP COLUMN due; ALTER TABLE layaways DROP COLUMN sale_number; ALTER TABLE layaways DROP COLUMN completed_at; ALTER TABLE layaways DROP COLUMN version; ALTER TABLE payments DROP COLUMN earlier; DROP TABLE return_payments; DROP TABLE return_lines; DROP INDEX idx_returns_client_ref; DROP INDEX idx_returns_sale; DROP INDEX idx_returns_created; ALTER TABLE returns DROP COLUMN client_ref; ALTER TABLE returns DROP COLUMN staff_name; ALTER TABLE returns DROP COLUMN reason; ALTER TABLE returns DROP COLUMN ex_vat_cents; ALTER TABLE returns DROP COLUMN vat_cents; ALTER TABLE sales DROP COLUMN void_reason; ALTER TABLE sales DROP COLUMN voided_by; ALTER TABLE sales DROP COLUMN voided_at; ALTER TABLE sales DROP COLUMN void_register; DROP INDEX idx_sales_client_ref; DROP INDEX idx_sales_at; ALTER TABLE sales DROP COLUMN client_ref; ALTER TABLE sales DROP COLUMN staff_name; ALTER TABLE sales DROP COLUMN customer_ref; ALTER TABLE sales DROP COLUMN held_name; ALTER TABLE sales DROP COLUMN quote_number; ALTER TABLE payments DROP COLUMN tendered_cents; ALTER TABLE payments DROP COLUMN change_cents; ALTER TABLE sale_lines DROP COLUMN exempt; ALTER TABLE sale_lines DROP COLUMN list_price_cents; ALTER TABLE sale_lines DROP COLUMN cost_cents; DELETE FROM schema_migrations WHERE id >= 3; DROP TABLE quotes; ALTER TABLE holds DROP COLUMN status; ALTER TABLE holds DROP COLUMN staff_name; ALTER TABLE holds DROP COLUMN recalled_at; ALTER TABLE holds DROP COLUMN recalled_by;");
  raw.close();
  const again = openDatabase(file);
  assert.equal(again.prepare("SELECT COUNT(*) AS c FROM products WHERE version = 1").get().c, 3710);
  assert.equal(MIGRATIONS.length, 14);
  again.close();
});

test("bad JSON gets a clear 400", async () => {
  await withServer(async ({ base }) => {
    const r = await fetch(`${base}/api/products`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{nope" });
    assert.equal(r.status, 400);
  });
});
