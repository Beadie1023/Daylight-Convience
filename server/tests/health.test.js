const { test } = require("node:test");
const assert = require("node:assert/strict");
const { withServer } = require("./helpers");
const { VERSION } = require("../index");

test("GET /api/health returns ok, version and dbOk", async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/api/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, "ok");
    assert.equal(body.version, VERSION);
    assert.equal(body.dbOk, true);
  });
});

test("GET /api/health says how many items the server holds and which folder its data is in", async () => {
  await withServer(async ({ base, dbPath }) => {
    const path = require("node:path");
    let body = await (await fetch(`${base}/api/health`)).json();
    assert.equal(body.items, 0);
    assert.equal(path.resolve(body.dataFolder), path.resolve(path.dirname(dbPath)));
    const made = await fetch(`${base}/api/products`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sku: "A1", name: "Item", stock: 1, price: 2, cost: 1, barcode: "", category: "T" }) });
    assert.equal(made.status, 201);
    body = await (await fetch(`${base}/api/health`)).json();
    assert.equal(body.items, 1);
  });
});
