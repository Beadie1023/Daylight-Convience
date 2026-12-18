const { test } = require("node:test");
const assert = require("node:assert/strict");
const { importBackup } = require("../import");
const { fakeHardwareBackup, withServer } = require("./helpers");

function call(base, method, p, body, headers = {}) {
  return fetch(`${base}${p}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
}
const R1 = { "X-Register": "R1", "X-Actor": "Ann" };

const item = (sku, name, price, qty, cost = 1) => ({ sku, name, price, qty, cost, exempt: false });
const store = { storeName: "Old Shop" };

// A backup the way the old single-till version writes it, with returns, a void and layaways in it.
function oldBackup() {
  const b = fakeHardwareBackup();
  b.sales = [
    { receiptNo: "FA-01001", at: "2025-03-10T15:00:00.000Z", cashier: "Manager", customerName: "Walk-in", customerId: "c1", bin: "",
      items: [item("1526", "Pipe", 10, 4)], subtotal: 40, vat: 4, discount: 0, total: 44, tender: "Cash",
      payments: [{ method: "Cash", amount: 44, tendered: 50, change: 6 }], tendered: 50, change: 6, store },
    { receiptNo: "FA-01002", at: "2025-03-10T15:30:00.000Z", cashier: "Manager", customerName: "Walk-in", customerId: "c1", bin: "",
      items: [item("1530", "Washers", 2.5, 10)], subtotal: 25, vat: 2.5, discount: 2.5, total: 25, tender: "Split",
      payments: [{ method: "Card", amount: 10 }, { method: "Cash", amount: 15, tendered: 20, change: 5 }], tendered: 30, change: 5, store,
      returns: [{ id: "R1741626000000", at: "2025-03-10T18:00:00.000Z", by: "Manager", reason: "Too many",
        lines: [{ sku: "1530", name: "Washers", price: 2.5, qty: 4, exempt: false }], exVat: 9.09, vat: 0.91, refund: 10 }] },
    { receiptNo: "FA-01003", at: "2025-03-10T17:00:00.000Z", cashier: "Manager", customerName: "Walk-in", customerId: "c1", bin: "",
      items: [item("1570", "Bolt", 10, 1)], subtotal: 10, vat: 1, discount: 0, total: 11, tender: "Card", payments: [{ method: "Card", amount: 11 }], store,
      voided: true, voidReason: "Rung twice", voidedBy: "Manager", voidedAt: "2025-03-11T15:00:00.000Z" },
    { receiptNo: "FA-01004", at: "2025-03-10T16:00:00.000Z", cashier: "Manager", customerName: "Layaway Lady", customerId: "c1", bin: "",
      items: [item("1578", "Nut", 10, 2)], subtotal: 20, vat: 2, discount: 0, total: 22, tender: "Layaway", layawayNo: "L-1001",
      payments: [{ method: "Card", amount: 10, earlier: true, ref: "L-1001", at: "2025-03-01T15:00:00.000Z" }, { method: "Cash", amount: 12, earlier: true, ref: "L-1001", at: "2025-03-05T15:00:00.000Z" }],
      tendered: 22, change: 0, store }
  ];
  b.layaways = [
    { no: "L-1001", at: "2025-03-01T15:00:00.000Z", by: "Manager", customerId: "", who: "Layaway Lady", phone: "555", bin: "", items: [item("1578", "Nut", 10, 2)],
      subtotal: 20, vat: 2, discount: 0, total: 22, due: "2025-04-30", notes: "", status: "completed", saleReceipt: "FA-01004", completedAt: "2025-03-10T16:00:00.000Z",
      payments: [{ at: "2025-03-01T15:00:00.000Z", by: "Manager", method: "Card", amount: 10 }, { at: "2025-03-05T15:00:00.000Z", by: "Manager", method: "Cash", amount: 12, tendered: 12, change: 0 }] },
    { no: "L-1002", at: "2025-03-02T15:00:00.000Z", by: "Manager", customerId: "", who: "Open Customer", phone: "556", bin: "", items: [item("1590", "Washer", 10, 3)],
      subtotal: 30, vat: 3, discount: 0, total: 33, due: "2025-04-01", notes: "", status: "open",
      payments: [{ at: "2025-03-02T15:00:00.000Z", by: "Manager", method: "Cash", amount: 10, tendered: 10, change: 0 }] },
    { no: "L-1003", at: "2025-03-03T15:00:00.000Z", by: "Manager", customerId: "", who: "Gone Customer", phone: "557", bin: "", items: [item("1607", "Pvc", 10, 2)],
      subtotal: 20, vat: 2, discount: 0, total: 22, due: "2025-04-02", notes: "", status: "cancelled",
      payments: [{ at: "2025-03-03T15:00:00.000Z", by: "Manager", method: "Card", amount: 8 }],
      cancel: { at: "2025-03-10T17:00:00.000Z", by: "Manager", fee: 0.8, refund: 7.2, reason: "Changed mind", pay: [{ method: "Card", amount: 7.2 }] } }
  ];
  return b;
}

test("history from an old till comes across whole: sales, returns, voids, layaways", async () => {
  await withServer(async ({ db, base }) => {
    const r = importBackup(db, oldBackup());
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.counts.sales, 4);
    assert.equal(r.counts.returns, 1);
    assert.equal(r.counts.layaways, 3);

    const sales = (await call(base, "GET", "/api/sales?from=2025-03-01&to=2025-03-31")).body.sales;
    assert.deepEqual(sales.map((s) => s.receiptNo), ["FA-01001", "FA-01002", "FA-01003", "FA-01004"]);
    const s2 = sales.find((s) => s.receiptNo === "FA-01002");
    assert.equal(s2.returns.length, 1);
    assert.equal(s2.returns[0].refund, 10);
    assert.deepEqual(s2.returns[0].pay, [{ method: "Card", amount: 4 }, { method: "Cash", amount: 6 }], "refund split by how it was paid");
    const s3 = sales.find((s) => s.receiptNo === "FA-01003");
    assert.deepEqual([s3.voided, s3.voidReason, s3.voidedBy, s3.voidedAt], [true, "Rung twice", "Manager", "2025-03-11T15:00:00.000Z"]);
    assert.equal(sales.find((s) => s.receiptNo === "FA-01004").payments.every((p) => p.earlier), true);
    assert.equal(sales.find((s) => s.receiptNo === "FA-01001").returns, undefined);

    const lays = (await call(base, "GET", "/api/layaways")).body.layaways;
    assert.deepEqual(lays.map((l) => [l.no, l.status]), [["L-1001", "completed"], ["L-1002", "open"], ["L-1003", "cancelled"]]);
    assert.equal(lays[0].saleReceipt, "FA-01004");
    assert.equal(lays[1].payments.length, 1);
    assert.equal(lays[1].due, "2025-04-01");
    assert.equal(lays[2].cancel.refund, 7.2);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM returns WHERE number LIKE 'VOID-%'").get().c, 0, "a void is no longer faked as a return");
  });
});

test("the old days' reports from imported history add up by the till's rules", async () => {
  await withServer(async ({ db, base }) => {
    importBackup(db, oldBackup());
    const day = async (d) => (await call(base, "GET", `/api/reports/daily?date=${d}`)).body.value;
    const d10 = await day("2025-03-10");
    assert.equal(d10.saleCount, 4, "the voided sale still counts on the day it was made");
    assert.equal(d10.totalCents, 4400 + 2500 + 1100 + 2200);
    assert.equal(d10.returnTotalCents, 1000);
    assert.equal(d10.layawayOutCents, 720);
    // takings that day: S1 cash 44, S2 card 10 + cash 15, S3 card 11 (the layaway sale's money was taken earlier);
    // less the return (card 4, cash 6) and the cancelled layaway's refund (card 7.20)
    assert.equal(d10.byMethodCents.Cash, 4400 + 1500 - 600);
    assert.equal(d10.byMethodCents.Card, 1000 + 1100 - 400 - 720);
    const d11 = await day("2025-03-11");
    assert.equal(d11.saleCount, 0);
    assert.equal(d11.voidCount, 1);
    assert.equal(d11.byMethodCents.Card, -1100, "the void's refund is taken off on the day it happened");
    assert.deepEqual((await day("2025-03-01")).byMethodCents, { Card: 1000 });
    assert.deepEqual((await day("2025-03-05")).byMethodCents, { Cash: 1200 });
    assert.deepEqual((await day("2025-03-02")).byMethodCents, { Cash: 1000 });
    assert.equal((await day("2025-03-03")).layawayInCents, 800);
  });
});

test("returns and voids carry on correctly from imported history", async () => {
  await withServer(async ({ db, base }) => {
    importBackup(db, oldBackup());
    // FA-01002 already had 4 of 10 returned; only 6 are left, and finishing refunds exactly what is left
    const over = await call(base, "POST", "/api/sales/FA-01002/return", { lines: [{ sku: "1530", qty: 7 }], reason: "x" }, R1);
    assert.equal(over.status, 409);
    assert.match(over.body.error, /only 6/);
    const fin = await call(base, "POST", "/api/sales/FA-01002/return", { lines: [{ sku: "1530", qty: 6 }], reason: "Rest back" }, R1);
    assert.equal(fin.status, 201, JSON.stringify(fin.body));
    assert.equal(fin.body.value.return.refund, 15, "25 paid, 10 already refunded");
    assert.deepEqual(fin.body.value.return.pay, [{ method: "Card", amount: 6 }, { method: "Cash", amount: 9 }]);
    assert.equal(fin.body.value.sale.returns.length, 2);
    assert.equal((await call(base, "POST", "/api/sales/FA-01002/return", { lines: [{ sku: "1530", qty: 1 }], reason: "x" }, R1)).status, 409);
    assert.equal((await call(base, "POST", "/api/sales/FA-01003/return", { lines: [{ sku: "1570", qty: 1 }], reason: "x" }, R1)).status, 409, "voided");
    assert.equal((await call(base, "POST", "/api/sales/FA-01001/void", { reason: "x" }, R1)).status, 200);
    assert.equal((await call(base, "POST", "/api/sales/FA-01002/void", { reason: "x" }, R1)).status, 409, "has returns");
  });
});

test("an imported layaway can be paid off and completed, or cancelled", async () => {
  await withServer(async ({ db, base }) => {
    importBackup(db, oldBackup());
    const before = db.prepare("SELECT stock FROM products WHERE sku = '1590'").get().stock;
    const p = await call(base, "POST", "/api/layaways/L-1002/payment", { amount: 23, method: "Card" }, R1);
    assert.equal(p.status, 201, JSON.stringify(p.body));
    assert.equal(p.body.value.layaway.payments.length, 2);
    const c = await call(base, "POST", "/api/layaways/L-1002/complete", {}, R1);
    assert.equal(c.status, 201, JSON.stringify(c.body));
    assert.deepEqual(c.body.value.sale.payments.map((x) => [x.method, x.amount, x.earlier]), [["Cash", 10, true], ["Card", 23, true]]);
    assert.equal(db.prepare("SELECT stock FROM products WHERE sku = '1590'").get().stock, before, "stock untouched on completion");
    assert.equal((await call(base, "POST", "/api/layaways/L-1003/cancel", { reason: "x" }, R1)).status, 409, "already cancelled");
    assert.equal((await call(base, "POST", "/api/layaways/L-1001/payment", { amount: 1, method: "Card" }, R1)).status, 409, "already completed");
  });
  await withServer(async ({ db, base }) => {
    importBackup(db, oldBackup());
    const before = db.prepare("SELECT stock FROM products WHERE sku = '1590'").get().stock;
    const c = await call(base, "POST", "/api/layaways/L-1002/cancel", { reason: "Moved away" }, R1);
    assert.equal(c.status, 200);
    assert.equal(c.body.value.layaway.cancel.fee, 1);
    assert.equal(c.body.value.layaway.cancel.refund, 9);
    assert.deepEqual(c.body.value.layaway.cancel.pay, [{ method: "Cash", amount: 9 }]);
    assert.equal(db.prepare("SELECT stock FROM products WHERE sku = '1590'").get().stock, before + 3);
  });
});
