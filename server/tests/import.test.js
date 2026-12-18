const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { openDatabase } = require("../db");
const { importBackup, loadBackup } = require("../import");
const { fakeHardwareBackup, tempDbPath, tempDir } = require("./helpers");

test("import of the fake data gives 3,710 items and 236 customers", () => {
  const backup = fakeHardwareBackup();
  assert.equal(backup.products.length, 3710);
  assert.equal(backup.customers.length, 236);
  const db = openDatabase(tempDbPath());
  const result = importBackup(db, backup);
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(result.counts.products, 3710);
  assert.equal(result.counts.customers, 236);
  const nP = db.prepare("SELECT COUNT(*) AS c FROM products").get().c;
  const nC = db.prepare("SELECT COUNT(*) AS c FROM customers").get().c;
  assert.equal(nP, 3710);
  assert.equal(nC, 236);
  const sample = db.prepare("SELECT price_cents, cost_cents FROM products WHERE sku = ?").get(backup.products[0].sku);
  assert.equal(typeof sample.price_cents, "number");
  assert.ok(Number.isInteger(sample.price_cents));
  db.close();
});

test("import rolls back completely on a bad file", () => {
  const db = openDatabase(tempDbPath());
  const bad = {
    products: [
      { sku: "OK-1", name: "Good item", price: 1.5, cost: 1, stock: 1, category: "A" },
      { sku: "BAD", name: "", price: 2, cost: 1, stock: 1, category: "A" }
    ],
    customers: [{ name: "Pat Sample" }],
    sales: [],
    settings: { shopName: "X", language: "en" }
  };
  const result = importBackup(db, bad);
  assert.equal(result.ok, false);
  assert.ok(result.errors.length > 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM products").get().c, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM customers").get().c, 0);
  db.close();
});

test("invalid JSON backup is rejected before the database changes", () => {
  const dir = tempDir();
  const file = path.join(dir, "bad.json");
  fs.writeFileSync(file, "{not json");
  assert.throws(() => loadBackup(file), /not valid JSON/);
});
