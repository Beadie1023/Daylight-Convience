const { test } = require("node:test");
const assert = require("node:assert/strict");
const { withServer } = require("./helpers");

function call(base, method, p, body, headers = {}) {
  return fetch(`${base}${p}`, { method, headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, body: await r.json() }));
}
const R1 = { "X-Register": "R1", "X-Actor": "Ann" };
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
async function addItem(base, sku, price = 10) {
  const r = await call(base, "POST", "/api/products", { sku, name: `Item ${sku}`, stock: 100, price, cost: 4, barcode: "", category: "T" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
}
async function sell(base, items, extra = {}) {
  const r = await call(base, "POST", "/api/sales", { tender: "Cash", tendered: 500, items, ...extra }, R1);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.value;
}
const stockOf = (db, sku) => db.prepare("SELECT stock FROM products WHERE sku = ?").get(sku).stock;
const report = async (base) => (await call(base, "GET", `/api/reports/daily?date=${today()}`, undefined, R1)).body.value;

test("a return can add items that are not on the receipt: they refund at their price and go back in stock", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", 10); await addItem(base, "B", 20);
    const s = await sell(base, [{ sku: "A", qty: 3, price: 10 }]); // 33.00
    const r = await call(base, "POST", `/api/sales/${s.receiptNo}/return`, { lines: [{ sku: "A", qty: 1 }], extras: [{ sku: "B", qty: 1 }] }, R1);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.value.return.refund, 33, "A 11.00 + B 22.00");
    assert.deepEqual(r.body.value.return.lines.map((l) => [l.sku, l.qty, Boolean(l.extra)]), [["A", 1, false], ["B", 1, true]]);
    assert.equal(stockOf(db, "A"), 98, "100 - 3 sold + 1 back");
    assert.equal(stockOf(db, "B"), 101);
    // the extra B does not use up anything on the receipt: all of A can still come back, nothing of B is "on" the receipt
    const more = await call(base, "POST", `/api/sales/${s.receiptNo}/return`, { lines: [{ sku: "A", qty: 2 }] }, R1);
    assert.equal(more.status, 201, JSON.stringify(more.body));
    assert.equal(more.body.value.return.refund, 22, "the return that finishes the sale refunds what is left of A only");
  });
});

test("extras only works; an unknown item or a missing quantity is refused", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", 10); await addItem(base, "B", 20);
    const s = await sell(base, [{ sku: "A", qty: 1, price: 10 }]);
    const url = `/api/sales/${s.receiptNo}/return`;
    assert.equal((await call(base, "POST", url, { lines: [], extras: [] }, R1)).status, 400);
    assert.equal((await call(base, "POST", url, { extras: [{ sku: "ZZZ", qty: 1 }] }, R1)).status, 400);
    assert.equal((await call(base, "POST", url, { extras: [{ sku: "B", qty: 0 }] }, R1)).status, 400);
    assert.equal((await call(base, "POST", url, { extras: [{ sku: "B", qty: 1.5 }] }, R1)).status, 400);
    const ok = await call(base, "POST", url, { extras: [{ sku: "B", qty: 2, price: 15 }] }, R1);
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.value.return.refund, 33, "2 x 15.00 + 10% VAT");
    assert.equal(stockOf(db, "B"), 102);
  });
});

test("an exchange: credit from what comes back pays part of the new sale, only the difference is taken, in one step", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", 10); await addItem(base, "B", 10);
    const s = await sell(base, [{ sku: "A", qty: 2, price: 10 }]); // 22.00
    const x = await call(base, "POST", "/api/sales", {
      tender: "Cash", tendered: 25, items: [{ sku: "B", qty: 3, price: 10 }], // 33.00
      exchange: { receiptNo: s.receiptNo, lines: [{ sku: "A", qty: 1 }] }
    }, R1);
    assert.equal(x.status, 201, JSON.stringify(x.body));
    const v = x.body.value;
    assert.equal(v.total, 33);
    assert.deepEqual(v.payments.map((p) => [p.method, p.amount]), [["Exchange credit", 11], ["Cash", 22]]);
    assert.equal(v.change, 3);
    assert.equal(v.exchangeFrom, s.receiptNo);
    assert.equal(v.exchange.return.exchangeFor, v.receiptNo);
    assert.equal(v.exchange.sale.returns.length, 1);
    assert.equal(stockOf(db, "A"), 99, "100 - 2 sold + 1 back");
    assert.equal(stockOf(db, "B"), 97);
    const rep = await report(base);
    assert.equal(rep.byMethodCents.Cash, 4400, "22.00 for the first sale + 22.00 difference; the credit is not money moving");
    assert.equal(rep.byMethodCents["Exchange credit"], undefined);
    // an exchange sale cannot be voided, and the same request sent twice saves once
    assert.equal((await call(base, "POST", `/api/sales/${v.receiptNo}/void`, { }, R1)).status, 409);
  });
});

test("an exchange worth less than the credit refunds the rest the way the original was paid; nothing is taken", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", 10); await addItem(base, "B", 10);
    const s = await sell(base, [{ sku: "A", qty: 2, price: 10 }]); // 22.00 cash
    const x = await call(base, "POST", "/api/sales", {
      tender: "Exchange credit", items: [{ sku: "B", qty: 1, price: 10 }], // 11.00
      exchange: { receiptNo: s.receiptNo, lines: [{ sku: "A", qty: 2 }] }
    }, R1);
    assert.equal(x.status, 201, JSON.stringify(x.body));
    const v = x.body.value;
    assert.deepEqual(v.payments.map((p) => [p.method, p.amount]), [["Exchange credit", 11]]);
    assert.equal(v.exchangeRefundBack, 11);
    assert.deepEqual(v.exchange.return.pay.map((p) => [p.method, p.amount]), [["Exchange credit", 11], ["Cash", 11]]);
    const rep = await report(base);
    assert.equal(rep.byMethodCents.Cash, 1100, "22.00 taken, 11.00 given back in cash");
  });
});

test("exchange rules: no account charge, credit must cover a credit-only sale, bad original is refused, nothing half-saved", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", 10); await addItem(base, "B", 10);
    const s = await sell(base, [{ sku: "A", qty: 1, price: 10 }]);
    const body = (over) => ({ tender: "Cash", tendered: 100, items: [{ sku: "B", qty: 1, price: 10 }], exchange: { receiptNo: s.receiptNo, lines: [{ sku: "A", qty: 1 }] }, ...over });
    assert.equal((await call(base, "POST", "/api/sales", body({ tender: "Account" }), R1)).status, 400);
    assert.equal((await call(base, "POST", "/api/sales", body({ tender: "Exchange credit", items: [{ sku: "B", qty: 5, price: 10 }] }), R1)).status, 400);
    assert.equal((await call(base, "POST", "/api/sales", { tender: "Exchange credit", items: [{ sku: "B", qty: 1, price: 10 }] }, R1)).status, 400);
    assert.equal((await call(base, "POST", "/api/sales", body({ exchange: { receiptNo: "NOPE", lines: [{ sku: "A", qty: 1 }] } }), R1)).status, 404);
    assert.equal((await call(base, "POST", "/api/sales", body({ exchange: { receiptNo: s.receiptNo, lines: [{ sku: "A", qty: 9 }] } }), R1)).status, 409);
    assert.equal(stockOf(db, "A"), 99);
    assert.equal(stockOf(db, "B"), 100, "nothing was sold by the refused requests");
    const ref = { clientRef: "x-1" };
    const a = await call(base, "POST", "/api/sales", body(ref), R1);
    const b = await call(base, "POST", "/api/sales", body(ref), R1);
    assert.equal(a.status, 201); assert.equal(b.status, 200);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM returns").get().c, 1, "the repeat did not return the item twice");
  });
});
