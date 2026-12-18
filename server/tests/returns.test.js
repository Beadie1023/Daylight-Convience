const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { withServer } = require("./helpers");
const tax = require("../tax");
const returns = require("../returns");

function call(base, method, p, body, headers = {}) {
  return fetch(`${base}${p}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
}
const R1 = { "X-Register": "R1", "X-Actor": "Ann" };
const R2 = { "X-Register": "R2", "X-Actor": "Bea" };
const line = (sku, qty, price) => ({ sku, qty, price });

async function addItem(base, sku, { stock = 100, price = 10, cost = 4, unit = "", noTrack = false } = {}) {
  const r = await call(base, "POST", "/api/products", { sku, name: `Item ${sku}`, stock, price, cost, unit, noTrack, barcode: "", category: "T" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
}
async function sell(base, items, extra = {}, headers = R1) {
  const r = await call(base, "POST", "/api/sales", { tender: "Card", items, ...extra }, headers);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.value;
}
const stockOf = (db, sku) => db.prepare("SELECT stock FROM products WHERE sku = ?").get(sku).stock;
const ret = (base, no, lines, reason = "Wrong size", extra = {}, headers = R1) =>
  call(base, "POST", `/api/sales/${no}/return`, { lines, reason, ...extra }, headers);

// ---- the server's refund rules against the till's own code -------------------

function tillRefundFunctions() {
  const src = fs.readFileSync(path.join(__dirname, "..", "..", "app.js"), "utf8");
  const grab = (marker) => {
    const i = src.indexOf(marker);
    assert.ok(i >= 0, `${marker} not found in app.js`);
    return src.slice(i, src.indexOf("\n}\n", i) + 3);
  };
  const oneLine = (marker) => src.split("\n").find((l) => l.startsWith(marker));
  return new Function("ENGINE", `
    const VAT_RATE = 0.10;
    const window = { POSTax: ENGINE };
    const taxConfig = () => window.POSTax.LEGACY_CONFIG;
    const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
    const paymentsOf = (s) => s.payments;
    ${grab("function lineAmounts(item)")}
    ${oneLine("function netEx(o)")}
    ${oneLine("function netVat(o)")}
    ${grab("function returnedQty(sale, sku)")}
    ${grab("function extrasPaid(sale)")}
    ${grab("function refundFor(sale, picks")}
    ${grab("function splitRefund(sale, amount)")}
    return { refundFor, splitRefund, returnedQty };
  `)(require("../../js/tax-engine.js"));
}

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

test("refunds match the till's own rules on thousands of random sales and return sequences", () => {
  const till = tillRefundFunctions();
  const rand = rng(99);
  const cfg = tax.LEGACY_CONFIG;
  let steps = 0;
  let floatEdges = 0;
  for (let n = 0; n < 1500; n++) {
    const items = Array.from({ length: 1 + Math.floor(rand() * 4) }, (_, i) => {
      const unit = rand() < 0.3 ? "ft" : "";
      return { sku: `S${i}`, name: `N${i}`, unit, price: Math.round(rand() * 20000) / 100 + 0.01, exempt: rand() < 0.1,
        qty: unit ? Math.round(rand() * 20000) / 1000 + 0.001 : 1 + Math.floor(rand() * 9) };
    });
    const discountIn = rand() < 0.5 ? Math.round(rand() * 3000) / 100 : 0;
    const t = tax.computeSale(items, discountIn, cfg);
    const cashPart = rand() < 0.5 ? t.total : Math.round(t.total * rand() * 100) / 100;
    const payments = rand() < 0.5 ? [{ method: "Card", amount: t.total }] : [{ method: "Card", amount: tax.r2(t.total - cashPart) }, { method: "Cash", amount: cashPart }];
    const base = { items, subtotal: t.subtotal, vat: t.vat, discount: t.discount, total: t.total, payments };
    const tillSale = { ...base, returns: [] };
    const prior = [];
    for (let guard = 0; guard < 8; guard++) {
      const open = items.filter((i) => tax.r3(i.qty - till.returnedQty(tillSale, i.sku)) > 0);
      if (!open.length) break;
      const picksMine = [];
      const picksTill = [];
      for (const i of open) {
        if (rand() < 0.5) continue;
        const left = tax.r3(i.qty - till.returnedQty(tillSale, i.sku));
        const q = i.unit ? Math.min(left, Math.max(0.001, Math.round(rand() * left * 1000) / 1000)) : Math.min(left, 1 + Math.floor(rand() * left));
        picksMine.push({ line: i, qty: q });
        picksTill.push({ line: i, qty: q });
      }
      if (!picksMine.length) continue;
      const mine = returns.refundFor(base, prior, picksMine, cfg);
      const theirs = till.refundFor(tillSale, picksTill);
      // The one deliberate difference: when the till's raw-decimal comparison misses that this return
      // finishes the sale (measured goods), the server still finishes it, so refunds add up exactly.
      const tillSeesFinish = items.every((i) => till.returnedQty(tillSale, i.sku) + (picksTill.find((p) => p.line.sku === i.sku)?.qty || 0) >= i.qty);
      const reallyFinishes = items.every((i) => tax.r3(till.returnedQty(tillSale, i.sku) + (picksTill.find((p) => p.line.sku === i.sku)?.qty || 0)) >= tax.r3(i.qty));
      if (tillSeesFinish === reallyFinishes) {
        assert.deepEqual(mine, theirs, `sale ${n} step ${steps}`);
      } else {
        floatEdges += 1;
        assert.equal(mine.refund, tax.r2(t.total - tax.r2(prior.reduce((a, r) => a + r.refund, 0))), `sale ${n}: the server finishes the sale`);
        assert.ok(Math.abs(mine.refund - theirs.refund) <= 0.02);
      }
      const payMine = returns.splitRefund(payments, mine.refund);
      assert.deepEqual(payMine, till.splitRefund(tillSale, mine.refund));
      const rec = { ...mine, lines: picksMine.map((p) => ({ sku: p.line.sku, qty: p.qty })), pay: payMine };
      prior.push(rec);
      tillSale.returns.push(rec);
      steps += 1;
    }
    // once everything is back, exactly the amount paid has been refunded, no more and no less
    if (items.every((i) => tax.r3(i.qty - till.returnedQty(tillSale, i.sku)) <= 0)) {
      assert.equal(tax.r2(prior.reduce((a, r) => a + r.refund, 0)), t.total, `sale ${n}: refunds add up to the total`);
      assert.equal(tax.r2(prior.reduce((a, r) => a + r.exVat + r.vat, 0)), t.total, `sale ${n}: ex-VAT plus VAT adds up`);
    }
  }
  assert.ok(steps > 1500);
  assert.ok(floatEdges > 0, "the test does exercise the measured-goods rounding case");
});

// ---- through the server -------------------------------------------------------

test("a partial return: items back in stock, refund worked out, audited, numbered", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 10 });
    const s = await sell(base, [line("A", 4, 10)]);
    assert.equal(s.total, 44);
    const r = await ret(base, s.receiptNo, [{ sku: "A", qty: 1 }]);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.value.return.id, "R1-R00001");
    assert.equal(r.body.value.return.refund, 11);
    assert.equal(r.body.value.return.vat, 1);
    assert.equal(r.body.value.return.exVat, 10);
    assert.deepEqual(r.body.value.return.pay, [{ method: "Card", amount: 11 }]);
    assert.equal(r.body.value.sale.returns.length, 1);
    assert.deepEqual(r.body.value.updated.map((u) => [u.sku, u.stock]), [["A", 7]]);
    assert.equal(stockOf(db, "A"), 7);
    const row = db.prepare("SELECT * FROM returns").get();
    assert.deepEqual([row.total_cents, row.ex_vat_cents, row.vat_cents], [1100, 1000, 100]);
    assert.equal(db.prepare("SELECT SUM(amount_cents) AS c FROM return_payments").get().c, 1100);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'return'").get().c, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sales WHERE voided = 0").get().c, 1, "the sale itself is untouched");
  });
});

test("returning everything refunds exactly what was paid, even with a discount", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 50, price: 3.33 });
    await addItem(base, "B", { stock: 50, price: 0.55 });
    const s = await sell(base, [line("A", 3, 3.33), line("B", 7, 0.55)], { discount: 1.07 });
    let refunded = 0;
    const a = await ret(base, s.receiptNo, [{ sku: "A", qty: 1 }]);
    const b = await ret(base, s.receiptNo, [{ sku: "A", qty: 2 }, { sku: "B", qty: 3 }]);
    const c = await ret(base, s.receiptNo, [{ sku: "B", qty: 4 }]);
    for (const r of [a, b, c]) { assert.equal(r.status, 201, JSON.stringify(r.body)); refunded += r.body.value.return.refund; }
    assert.equal(tax.r2(refunded), s.total);
    const rows = db.prepare("SELECT SUM(total_cents) AS t, SUM(ex_vat_cents + vat_cents) AS ev FROM returns").get();
    assert.equal(rows.t, Math.round(s.total * 100));
    assert.equal(rows.ev, rows.t);
    assert.equal(stockOf(db, "A"), 50);
    assert.equal(stockOf(db, "B"), 50);
    assert.equal((await ret(base, s.receiptNo, [{ sku: "A", qty: 1 }])).status, 409, "nothing left to return");
  });
});

test("a split-paid sale is refunded to card and cash in proportion", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A", { price: 10 });
    const s = await sell(base, [line("A", 2, 10)], { tender: "Split", cardAmount: 5, tendered: 20 }); // 22.00: card 5, cash 17
    const r = await ret(base, s.receiptNo, [{ sku: "A", qty: 1 }]);
    assert.equal(r.body.value.return.refund, 11);
    assert.deepEqual(r.body.value.return.pay, [{ method: "Card", amount: 2.5 }, { method: "Cash", amount: 8.5 }]);
  });
});

test("bad returns are refused and change nothing", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 10 });
    await addItem(base, "L", { stock: 100, price: 2, unit: "ft" });
    await addItem(base, "Z", { stock: 5, price: 1 });
    const s = await sell(base, [line("A", 2, 10), line("L", 5.5, 2)]);
    const before = stockOf(db, "A");
    const cases = [
      [[{ sku: "A", qty: 3 }], "Wrong", 409],
      [[{ sku: "A", qty: 1.5 }], "Wrong", 400],
      [[{ sku: "A", qty: 0 }], "Wrong", 400],
      [[{ sku: "Z", qty: 1 }], "Wrong", 400],
      [[], "Wrong", 400],
      [[{ sku: "L", qty: 5.6 }], "Wrong", 409]
    ];
    for (const [lines, reason, status] of cases) {
      assert.equal((await ret(base, s.receiptNo, lines, reason)).status, status, JSON.stringify(lines));
    }
    assert.equal((await ret(base, "NOPE", [{ sku: "A", qty: 1 }])).status, 404);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM returns").get().c, 0);
    assert.equal(stockOf(db, "A"), before);
    // a part of a measured item is allowed
    assert.equal((await ret(base, s.receiptNo, [{ sku: "L", qty: 2.25 }])).status, 201);
  });
});

test("sending the same return twice refunds once", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 10 });
    const s = await sell(base, [line("A", 2, 10)]);
    const first = await ret(base, s.receiptNo, [{ sku: "A", qty: 1 }], "x", { clientRef: "ret-1" });
    const again = await ret(base, s.receiptNo, [{ sku: "A", qty: 1 }], "x", { clientRef: "ret-1" });
    assert.equal(first.status, 201);
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(again.body.value.return.id, first.body.value.return.id);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM returns").get().c, 1);
    assert.equal(stockOf(db, "A"), 9, "stock was put back once");
  });
});

test("two registers returning the same last item at once: only one refund", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 5, price: 10 });
    const s = await sell(base, [line("A", 1, 10)]);
    const [x, y] = await Promise.all([ret(base, s.receiptNo, [{ sku: "A", qty: 1 }], "a", {}, R1), ret(base, s.receiptNo, [{ sku: "A", qty: 1 }], "b", {}, R2)]);
    assert.deepEqual([x.status, y.status].sort(), [201, 409]);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM returns").get().c, 1);
    assert.equal(stockOf(db, "A"), 5);
  });
});

test("a void cancels the whole sale and puts the stock back; the sale stays on record", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 10 });
    await addItem(base, "N", { stock: 0, price: 1, noTrack: true });
    const s = await sell(base, [line("A", 3, 10), line("N", 2, 1)]);
    assert.equal(stockOf(db, "A"), 7);
    const v = await call(base, "POST", `/api/sales/${s.receiptNo}/void`, { reason: "Rung twice" }, R2);
    assert.equal(v.status, 200, JSON.stringify(v.body));
    assert.equal(v.body.value.sale.voided, true);
    assert.equal(v.body.value.sale.voidReason, "Rung twice");
    assert.equal(v.body.value.sale.voidedBy, "Bea");
    assert.equal(v.body.value.sale.voidRegister, "R2");
    assert.equal(stockOf(db, "A"), 10);
    assert.equal(stockOf(db, "N"), 0, "uncounted items stay uncounted");
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sales").get().c, 1, "the sale is still there");
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'void'").get().c, 1);
    assert.equal((await call(base, "POST", `/api/sales/${s.receiptNo}/void`, { reason: "again" }, R1)).status, 409);
    assert.equal((await ret(base, s.receiptNo, [{ sku: "A", qty: 1 }])).status, 409, "a voided sale cannot be returned");
    assert.equal((await call(base, "POST", "/api/sales/NOPE/void", { reason: "x" }, R1)).status, 404);
  });
});

test("a sale with a return cannot be voided", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 10 });
    const s = await sell(base, [line("A", 2, 10)]);
    await ret(base, s.receiptNo, [{ sku: "A", qty: 1 }]);
    const v = await call(base, "POST", `/api/sales/${s.receiptNo}/void`, { reason: "x" }, R1);
    assert.equal(v.status, 409);
    assert.match(v.body.error, /returns/);
    assert.equal(stockOf(db, "A"), 9);
  });
});

test("returns and voids need a manager when sign-in is on", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A", { stock: 10, price: 10 });
    const s = await sell(base, [line("A", 2, 10)]);
    await call(base, "POST", "/api/staff", { name: "Boss", role: "manager", pin: "482915" });
    await call(base, "POST", "/api/staff", { name: "Till", role: "cashier", pin: "739204" });
    const cur = (await call(base, "GET", "/api/settings")).body.settings;
    await call(base, "PUT", "/api/settings", { ...cur, requireSignIn: true });
    const staff = (await call(base, "GET", "/api/staff")).body.staff;
    const login = async (name, pin) => ({ Authorization: `Bearer ${(await call(base, "POST", "/api/login", { staffId: staff.find((x) => x.name === name).id, pin })).body.token}`, "X-Register": "R1" });
    const till = await login("Till", "739204");
    const boss = await login("Boss", "482915");
    assert.equal((await ret(base, s.receiptNo, [{ sku: "A", qty: 1 }], "x", {}, {})).status, 401);
    assert.equal((await ret(base, s.receiptNo, [{ sku: "A", qty: 1 }], "x", {}, till)).status, 403);
    assert.equal((await call(base, "POST", `/api/sales/${s.receiptNo}/void`, { reason: "x" }, till)).status, 403);
    const ok = await ret(base, s.receiptNo, [{ sku: "A", qty: 1 }], "x", {}, boss);
    assert.equal(ok.status, 201);
    assert.equal(ok.body.value.return.by, "Boss");
  });
});

test("sales history carries returns and voids, and includes an old sale that was returned recently", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 50, price: 10 });
    const old = await sell(base, [line("A", 2, 10)]);
    const fresh = await sell(base, [line("A", 1, 10)]);
    const gone = await sell(base, [line("A", 1, 10)]);
    db.prepare("UPDATE sales SET at = '2020-01-01T12:00:00.000Z' WHERE number = ?").run(old.receiptNo);
    await ret(base, old.receiptNo, [{ sku: "A", qty: 1 }]);
    await call(base, "POST", `/api/sales/${gone.receiptNo}/void`, { reason: "oops" }, R1);
    const list = (await call(base, "GET", "/api/sales")).body.sales;
    assert.deepEqual(list.map((x) => x.receiptNo), [old.receiptNo, fresh.receiptNo, gone.receiptNo].sort());
    const o = list.find((x) => x.receiptNo === old.receiptNo);
    assert.equal(o.returns.length, 1);
    assert.equal(o.returns[0].register, "R1");
    assert.equal(list.find((x) => x.receiptNo === gone.receiptNo).voided, true);
    assert.equal(list.find((x) => x.receiptNo === fresh.receiptNo).returns, undefined);
  });
});

const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

test("the day's report counts a return or void on the day it happened, and rebuilds from the rows", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 500, price: 10, cost: 4 });
    await addItem(base, "B", { stock: 500, price: 2.5, cost: 1 });
    const yesterday = new Date(Date.now() - 24 * 3600 * 1000);
    const s1 = await sell(base, [line("A", 5, 10)], { tender: "Cash", tendered: 100 }, R1);          // will be "yesterday"
    const s2 = await sell(base, [line("A", 2, 10), line("B", 4, 2.5)], { tender: "Split", cardAmount: 10, tendered: 50, discount: 2 }, R1);
    const s3 = await sell(base, [line("B", 10, 2.5)], { tender: "Card" }, R2);
    const s4 = await sell(base, [line("A", 1, 10)], { tender: "Cash", tendered: 20 }, R2);
    db.prepare("UPDATE sales SET at = ? WHERE number = ?").run(new Date(yesterday.getTime()).toISOString(), s1.receiptNo);

    // today: part of yesterday's sale comes back at register 2; s3 is voided at register 1; part of s2 returned at R1
    const rA = await ret(base, s1.receiptNo, [{ sku: "A", qty: 2 }], "Too big", {}, R2);
    const rB = await ret(base, s2.receiptNo, [{ sku: "B", qty: 4 }], "Changed mind", {}, R1);
    const vC = await call(base, "POST", `/api/sales/${s3.receiptNo}/void`, { reason: "Duplicate" }, R1);
    assert.equal(rA.status, 201); assert.equal(rB.status, 201); assert.equal(vC.status, 200);

    const today = localDay();
    const rep = (await call(base, "GET", `/api/reports/daily?date=${today}`)).body.value;
    const yRep = (await call(base, "GET", `/api/reports/daily?date=${localDay(yesterday)}`)).body.value;

    // Yesterday: the whole sale counts there, and the return made today does not reduce it.
    assert.equal(yRep.saleCount, 1);
    assert.equal(yRep.totalCents, 5500);
    assert.equal(yRep.returnCount, 0);
    assert.equal(yRep.netTotalCents, 5500);

    // Today, rebuilt from the raw rows.
    const todays = db.prepare("SELECT * FROM sales WHERE number <> ?").all(s1.receiptNo);
    const retRows = db.prepare("SELECT * FROM returns").all();
    const gross = todays.reduce((a, s) => a + s.total_cents, 0);
    const retCents = retRows.reduce((a, r) => a + r.total_cents, 0);
    const voidCents = db.prepare("SELECT SUM(total_cents) AS c FROM sales WHERE voided = 1").get().c;
    assert.equal(rep.saleCount, 3, "the voided sale still counts on the day it was made");
    assert.equal(rep.totalCents, gross);
    assert.equal(rep.returnCount, 2);
    assert.equal(rep.returnTotalCents, retCents);
    assert.equal(rep.voidCount, 1);
    assert.equal(rep.voidTotalCents, voidCents);
    assert.equal(rep.netTotalCents, gross - retCents - voidCents);
    assert.equal(rep.netSalesCents + rep.netVatCents, rep.netTotalCents, "net sales plus net VAT is the net money");
    const methods = rep.byMethodCents;
    assert.equal(Object.values(methods).reduce((a, b) => a + b, 0), rep.netTotalCents, "cash plus card is the net money");
    // by method: taken today, less refunds paid back today (returns), less the voided sale's payments
    const taken = (m) => db.prepare("SELECT COALESCE(SUM(p.amount_cents), 0) AS c FROM payments p JOIN sales s ON s.id = p.sale_id WHERE p.method = ? AND s.number <> ?").get(m, s1.receiptNo).c;
    const refunded = (m) => db.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS c FROM return_payments WHERE method = ?").get(m).c;
    const voided = (m) => db.prepare("SELECT COALESCE(SUM(p.amount_cents), 0) AS c FROM payments p JOIN sales s ON s.id = p.sale_id WHERE p.method = ? AND s.voided = 1").get(m).c;
    for (const m of ["Cash", "Card"]) assert.equal(methods[m], taken(m) - refunded(m) - voided(m), `${m} in the drawer and on the terminal`);
    // units: sold today 2+4+10+1 = 17 and 2 of A came back from the old sale ... less returns (4 B, 2 A) and the voided 10 B
    assert.equal(rep.units, (2 + 4 + 10 + 1) - 4 - 2 - 10);

    // each register's report: refunds belong to the register that handed the money back
    const r1 = (await call(base, "GET", `/api/reports/daily?date=${today}&register=R1`)).body.value;
    const r2 = (await call(base, "GET", `/api/reports/daily?date=${today}&register=R2`)).body.value;
    assert.equal(r1.returnCount, 1);
    assert.equal(r2.returnCount, 1, "the old sale was returned at register 2, so R2 paid the refund");
    assert.equal(r1.voidCount, 1);
    assert.equal(r2.voidCount, 0);
    assert.equal(r1.netTotalCents + r2.netTotalCents, rep.netTotalCents, "the registers add up to the shop");
    assert.equal(r1.refundTotalCents + r2.refundTotalCents, rep.refundTotalCents);
    for (const k of ["Cash", "Card"]) assert.equal((r1.byMethodCents[k] || 0) + (r2.byMethodCents[k] || 0), methods[k] || 0, `${k} adds up across registers`);
    assert.equal(r1.netSalesCents + r2.netSalesCents, rep.netSalesCents);
    assert.equal(r1.netVatCents + r2.netVatCents, rep.netVatCents);
  });
});
