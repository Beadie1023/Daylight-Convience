const { test } = require("node:test");
const assert = require("node:assert/strict");
const { importBackup } = require("../import");
const { fakeHardwareBackup, withServer } = require("./helpers");

test("GET /api/products and /api/customers return the imported lists in till shape", async () => {
  await withServer(async ({ db, base }) => {
    const backup = fakeHardwareBackup();
    const result = importBackup(db, backup);
    assert.equal(result.ok, true);

    const pRes = await fetch(`${base}/api/products`);
    assert.equal(pRes.status, 200);
    assert.equal(pRes.headers.get("cache-control"), "no-store");
    const { products } = await pRes.json();
    assert.equal(products.length, 3710);
    const first = products[0];
    const src = backup.products[0];
    assert.equal(first.sku, src.sku);
    assert.equal(first.name, src.name);
    assert.equal(first.price, Number(src.price)); // dollars again, not cents
    assert.equal(first.cost, Number(src.cost));
    assert.equal(typeof first.noTrack, "boolean");

    const cRes = await fetch(`${base}/api/customers`);
    const { customers } = await cRes.json();
    assert.equal(customers.length, 236);
    assert.ok(customers.every((c) => typeof c.id === "string" && c.id.length > 0));
    assert.equal(new Set(customers.map((c) => c.id)).size, customers.length, "customer ids must be unique");
    const withBin = backup.customers.find((c) => c.bin);
    if (withBin) {
      assert.equal(customers.find((c) => c.name === withBin.name).bin, String(withBin.bin));
    }
  });
});

test("inactive items and customers are hidden, not deleted", async () => {
  await withServer(async ({ db, base }) => {
    importBackup(db, fakeHardwareBackup());
    const sku = db.prepare("SELECT sku FROM products ORDER BY id LIMIT 1").get().sku;
    db.prepare("UPDATE products SET active = 0 WHERE sku = ?").run(sku);
    const { products } = await (await fetch(`${base}/api/products`)).json();
    assert.equal(products.length, 3709);
    assert.ok(!products.some((p) => p.sku === sku));
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM products").get().c, 3710);
  });
});

test("empty database returns empty lists, not errors", async () => {
  await withServer(async ({ base }) => {
    assert.deepEqual((await (await fetch(`${base}/api/products`)).json()).products, []);
    assert.deepEqual((await (await fetch(`${base}/api/customers`)).json()).customers, []);
  });
});
