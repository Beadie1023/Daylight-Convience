const { test } = require("node:test");
const assert = require("node:assert/strict");
const { withServer } = require("./helpers");
const { createApi } = require("../../js/api");

// The till's own API client (the code app.js calls) against the real server.
function till(base, code, actor) {
  const data = {};
  const storage = { getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => { data[k] = String(v); }, removeItem: (k) => { delete data[k]; } };
  return createApi({ fetch: (p, o) => fetch(base + p, o), storage, search: "?useServer=1", context: () => ({ register: code, actor }) });
}

test("the till's client can adjust, receive and count, and reads everything back", async () => {
  await withServer(async ({ db, base }) => {
    const a = till(base, "R1", "Ann"), b = till(base, "R2", "Bea");
    await a.createProduct({ sku: "A", name: "Item A", stock: 10, price: 10, cost: 4, barcode: "", category: "Tools" });

    const adj = await a.stockAdjust({ sku: "A", delta: 5, clientRef: "r1" });
    assert.equal(adj.product.stock, 15);
    await assert.rejects(a.stockAdjust({ sku: "A", delta: -99 }), (e) => e.status === 409 && /below zero/.test(e.message));

    const rcv = await a.receiveDelivery({ supplier: "Acme", ref: "I-1", lines: [{ sku: "A", qty: 5, cost: 6 }], clientRef: "d1" });
    assert.equal(rcv.updated[0].stock, 20);
    assert.equal((await b.getReceipts())[0].supplier, "Acme", "another register sees the delivery");

    const c = await a.startCount({ name: "Count", scope: "Tools", blind: false, clientRef: "c1" });
    const id = c.count.id;
    const l = await b.countAction(id, "lines", { sku: "A", counted: 18, mode: "set" });
    assert.equal(l.line.by, "Bea");
    const seen = (await a.getCounts())[0];
    assert.equal(seen.lines.A.counted, 18, "the first register sees the second one's count line");
    const done = await a.countAction(id, "apply", { zero: false });
    assert.equal(done.updated[0].stock, 18);
    assert.equal(db.prepare("SELECT stock FROM products WHERE sku = 'A'").get().stock, 18);
    assert.equal((await a.getCounts())[0].status, "applied");
  });
});
