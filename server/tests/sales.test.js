const { test } = require("node:test");
const assert = require("node:assert/strict");
const { withServer } = require("./helpers");
const tax = require("../tax");

function call(base, method, path, body, headers = {}) {
  return fetch(`${base}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
}
const R1 = { "X-Register": "R1", "X-Actor": "Ann" };
const R2 = { "X-Register": "R2", "X-Actor": "Bea" };

async function addItem(base, sku, { stock = 10, price = 5, cost = 2, noTrack = false } = {}) {
  const r = await call(base, "POST", "/api/products", { sku, name: `Item ${sku}`, stock, price, cost, noTrack, barcode: "", category: "Test" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
}
const stockOf = (db, sku) => db.prepare("SELECT stock FROM products WHERE sku = ?").get(sku).stock;
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;
const line = (sku, qty, price) => ({ sku, qty, price });

test("a cash sale: totals worked out by the server, saved in cents, stock down, receipt numbered", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 3.25, cost: 2.05 });
    await addItem(base, "B", { stock: 50, price: 0.55, cost: 0.34 });
    const r = await call(base, "POST", "/api/sales", {
      items: [line("A", 2, 3.25), line("B", 10, 0.55)], discount: 1.5, tender: "Cash", tendered: 20, clientTotal: 11.7, customerId: "c1"
    }, R1);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const s = r.body.value;
    assert.equal(s.receiptNo, "R1-00001");
    assert.equal(s.subtotal, 12);
    assert.equal(s.vat, 1.2);
    assert.equal(s.discount, 1.5);
    assert.equal(s.total, 11.7);
    assert.equal(s.change, 8.3);
    assert.equal(s.cashier, "Ann");
    assert.equal(s.customerName, "Walk-in");
    assert.deepEqual(s.stock, { A: 8, B: 40 });

    const row = db.prepare("SELECT * FROM sales").get();
    assert.deepEqual([row.subtotal_cents, row.tax_cents, row.discount_cents, row.total_cents], [1200, 120, 150, 1170]);
    const lines = db.prepare("SELECT * FROM sale_lines ORDER BY id").all();
    assert.deepEqual(lines.map((l) => [l.sku, l.qty, l.unit_price_cents, l.line_total_cents, l.tax_cents, l.cost_cents]),
      [["A", 2, 325, 650, 65, 205], ["B", 10, 55, 550, 55, 34]]);
    const pay = db.prepare("SELECT * FROM payments").all();
    assert.deepEqual(pay.map((p) => [p.method, p.amount_cents, p.tendered_cents, p.change_cents]), [["Cash", 1170, 2000, 830]]);
    assert.equal(stockOf(db, "A"), 8);
    assert.equal(stockOf(db, "B"), 40);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'sale'").get().c, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'discount'").get().c, 1);

    const list = (await call(base, "GET", "/api/sales")).body.sales;
    assert.equal(list.length, 1);
    assert.equal(list[0].receiptNo, "R1-00001");
    assert.equal(list[0].voided, false);
    assert.equal(list[0].items[0].cost, 2.05);
  });
});

test("card and split payments are built by the server", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { price: 10 }); // 11.00 with VAT
    const card = await call(base, "POST", "/api/sales", { items: [line("A", 1, 10)], tender: "Card" }, R1);
    assert.deepEqual(card.body.value.payments, [{ method: "Card", amount: 11 }]);
    const split = await call(base, "POST", "/api/sales", { items: [line("A", 1, 10)], tender: "Split", cardAmount: 4, tendered: 10 }, R1);
    assert.deepEqual(split.body.value.payments, [{ method: "Card", amount: 4 }, { method: "Cash", amount: 7, tendered: 10, change: 3 }]);
    assert.equal(split.body.value.tendered, 14);
    assert.equal(split.body.value.change, 3);
    const rows = db.prepare("SELECT method, amount_cents FROM payments WHERE sale_id = 2 ORDER BY id").all();
    assert.deepEqual(rows.map((r) => [r.method, r.amount_cents]), [["Card", 400], ["Cash", 700]]);
  });
});

test("bad payments are refused and change nothing, not even the receipt counter", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 5, price: 10 });
    for (const bad of [
      { tender: "Cash", tendered: 10.99 },
      { tender: "Split", cardAmount: 0, tendered: 20 },
      { tender: "Split", cardAmount: 11, tendered: 20 },
      { tender: "Split", cardAmount: 5, tendered: 1 },
      { tender: "Cheque" }
    ]) {
      const r = await call(base, "POST", "/api/sales", { items: [line("A", 1, 10)], ...bad }, R1);
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    assert.equal(count(db, "sales"), 0);
    assert.equal(stockOf(db, "A"), 5);
    const ok = await call(base, "POST", "/api/sales", { items: [line("A", 1, 10)], tender: "Card" }, R1);
    assert.equal(ok.body.value.receiptNo, "R1-00001", "no receipt number was used up");
  });
});

test("if the total on the register is different from the server's, nothing is charged", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 5, price: 10 });
    const r = await call(base, "POST", "/api/sales", { items: [line("A", 1, 10)], tender: "Card", clientTotal: 10 }, R1);
    assert.equal(r.status, 409);
    assert.equal(r.body.serverTotal, 11);
    assert.equal(count(db, "sales"), 0);
    assert.equal(stockOf(db, "A"), 5);
  });
});

test("bad requests are refused", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 5, price: 10 });
    const cases = [
      [{ items: [], tender: "Card" }, 400],
      [{ items: [line("A", 0, 10)], tender: "Card" }, 400],
      [{ items: [line("A", 1.2345, 10)], tender: "Card" }, 400],
      [{ items: [line("A", 1, -1)], tender: "Card" }, 400],
      [{ items: [line("", 1, 10)], tender: "Card" }, 400],
      [{ items: [line("NOPE", 1, 10)], tender: "Card" }, 409],
      [{ items: [line("A", 1, 10)], tender: "Card", discount: -5 }, 400]
    ];
    for (const [body, status] of cases) {
      assert.equal((await call(base, "POST", "/api/sales", body, R1)).status, status, JSON.stringify(body));
    }
    assert.equal(count(db, "sales"), 0);
  });
});

test("not enough stock blocks the sale; 'allow' lets it through and stock stops at zero", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 3, price: 10 });
    const refused = await call(base, "POST", "/api/sales", { items: [line("A", 4, 10)], tender: "Card" }, R1);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.onHand, 3);
    assert.equal(stockOf(db, "A"), 3);
    assert.equal(count(db, "sales"), 0);

    const cur = (await call(base, "GET", "/api/settings")).body.settings;
    assert.equal(cur.stockPolicy, "block");
    await call(base, "PUT", "/api/settings", { ...cur, stockPolicy: "allow" });
    const allowed = await call(base, "POST", "/api/sales", { items: [line("A", 4, 10)], tender: "Card" }, R1);
    assert.equal(allowed.status, 201);
    assert.equal(stockOf(db, "A"), 0, "never negative");
  });
});

test("items that are not counted never block a sale and keep their stock", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "N", { stock: 0, price: 1, noTrack: true });
    const r = await call(base, "POST", "/api/sales", { items: [line("N", 500, 1)], tender: "Card" }, R1);
    assert.equal(r.status, 201);
    assert.equal(stockOf(db, "N"), 0);
  });
});

test("two registers selling the last item at the same moment: only one succeeds", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "LAST", { stock: 1, price: 10 });
    for (let round = 0; round < 3; round++) {
      await call(base, "PUT", "/api/products/LAST", { version: db.prepare("SELECT version FROM products WHERE sku = 'LAST'").get().version, product: { sku: "LAST", name: "Item LAST", stock: 1, price: 10, cost: 2, barcode: "", category: "Test" } });
      const [a, b] = await Promise.all([
        call(base, "POST", "/api/sales", { items: [line("LAST", 1, 10)], tender: "Card" }, R1),
        call(base, "POST", "/api/sales", { items: [line("LAST", 1, 10)], tender: "Card" }, R2)
      ]);
      assert.deepEqual([a.status, b.status].sort(), [201, 409], `round ${round}`);
      assert.equal(stockOf(db, "LAST"), 0);
    }
    assert.equal(count(db, "sales"), 3);
  });
});

test("many registers racing for limited stock sell exactly what is there", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "ST", { stock: 5, price: 2 });
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      call(base, "POST", "/api/sales", { items: [line("ST", 1, 2)], tender: "Card" }, i % 2 ? R1 : R2)));
    assert.equal(results.filter((r) => r.status === 201).length, 5);
    assert.equal(results.filter((r) => r.status === 409).length, 7);
    assert.equal(stockOf(db, "ST"), 0);
    const numbers = db.prepare("SELECT number FROM sales").all().map((r) => r.number);
    assert.equal(new Set(numbers).size, 5, "no receipt number is used twice");
  });
});

test("receipt numbers are per register and never clash", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 100, price: 1 });
    const out = [];
    for (const h of [R1, R2, R1, R2, R2]) out.push((await call(base, "POST", "/api/sales", { items: [line("A", 1, 1)], tender: "Card" }, h)).body.value.receiptNo);
    assert.deepEqual(out, ["R1-00001", "R2-00001", "R1-00002", "R2-00002", "R2-00003"]);
  });
});

test("sending the same sale twice saves it once", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 4 });
    const body = { items: [line("A", 2, 4)], tender: "Card", clientRef: "abc-123" };
    const first = await call(base, "POST", "/api/sales", body, R1);
    const again = await call(base, "POST", "/api/sales", body, R1);
    assert.equal(first.status, 201);
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(again.body.value.receiptNo, first.body.value.receiptNo);
    assert.equal(count(db, "sales"), 1);
    assert.equal(stockOf(db, "A"), 8, "stock went down once");
    const [x, y] = await Promise.all([
      call(base, "POST", "/api/sales", { ...body, clientRef: "race-1" }, R1),
      call(base, "POST", "/api/sales", { ...body, clientRef: "race-1" }, R2)
    ]);
    assert.deepEqual([x.status, y.status].sort(), [200, 201]);
    assert.equal(count(db, "sales"), 2);
  });
});

test("the server, not the register, decides cost, name and tax status", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 10, cost: 6 });
    const r = await call(base, "POST", "/api/sales", {
      items: [{ sku: "A", qty: 1, price: 10, cost: 0.01, exempt: true, name: "Something else" }], tender: "Card"
    }, R1);
    assert.equal(r.status, 201);
    assert.equal(r.body.value.vat, 1, "the register cannot make an item VAT-exempt");
    assert.equal(r.body.value.items[0].cost, 6);
    assert.equal(r.body.value.items[0].name, "Item A");
    assert.equal(db.prepare("SELECT cost_cents FROM sale_lines").get().cost_cents, 600);
  });
});

test("a changed price is allowed and logged; the list price is kept", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 10 });
    const r = await call(base, "POST", "/api/sales", { items: [line("A", 1, 8)], tender: "Card" }, R1);
    assert.equal(r.body.value.total, 8.8);
    assert.equal(db.prepare("SELECT list_price_cents, unit_price_cents FROM sale_lines").get().list_price_cents, 1000);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'price changed'").get().c, 1);
  });
});

test("a stock change makes an older item screen out of date, so it cannot overwrite the new stock", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 10 });
    await call(base, "POST", "/api/sales", { items: [line("A", 1, 10)], tender: "Card" }, R1);
    const stale = await call(base, "PUT", "/api/products/A", { version: 1, product: { sku: "A", name: "Item A", stock: 10, price: 10, cost: 2, barcode: "", category: "Test" } });
    assert.equal(stale.status, 409);
  });
});

test("a sale made from a quote marks it sold in the same transaction; a failed sale leaves it open", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 2, price: 10 });
    const q = (await call(base, "POST", "/api/quotes", {
      items: [line("A", 1, 10)], subtotal: 10, vat: 1, discount: 0, total: 11, validUntil: "2026-12-31"
    }, R1)).body.value;
    // too big a sale: rolled back, quote still open
    const bad = await call(base, "POST", "/api/sales", { items: [line("A", 5, 10)], tender: "Card", quoteNo: q.no }, R1);
    assert.equal(bad.status, 409);
    assert.equal(db.prepare("SELECT status FROM quotes").get().status, "open");
    const ok = await call(base, "POST", "/api/sales", { items: [line("A", 1, 10)], tender: "Card", quoteNo: q.no }, R1);
    assert.equal(ok.status, 201);
    assert.equal(ok.body.value.quoteNo, q.no);
    const qr = db.prepare("SELECT status, receipt_no FROM quotes").get();
    assert.deepEqual([qr.status, qr.receipt_no], ["converted", ok.body.value.receiptNo]);
    const again = await call(base, "POST", "/api/sales", { items: [line("A", 1, 10)], tender: "Card", quoteNo: q.no }, R2);
    assert.equal(again.status, 409);
    assert.equal(stockOf(db, "A"), 1, "the refused second sale took nothing");
    assert.equal(count(db, "sales"), 1);
    assert.equal((await call(base, "POST", "/api/sales", { items: [line("A", 1, 10)], tender: "Card", quoteNo: "NOPE" }, R1)).status, 404);
  });
});

test("two registers selling the same quote at once: only one sale goes through", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 10 });
    const q = (await call(base, "POST", "/api/quotes", { items: [line("A", 1, 10)], subtotal: 10, vat: 1, total: 11, validUntil: "2026-12-31" }, R1)).body.value;
    const [a, b] = await Promise.all([
      call(base, "POST", "/api/sales", { items: [line("A", 1, 10)], tender: "Card", quoteNo: q.no }, R1),
      call(base, "POST", "/api/sales", { items: [line("A", 1, 10)], tender: "Card", quoteNo: q.no }, R2)
    ]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    assert.equal(count(db, "sales"), 1);
    assert.equal(stockOf(db, "A"), 9);
  });
});

test("the customer's tax ID is saved on the customer; a named customer appears on the sale", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 10 });
    const c = (await call(base, "POST", "/api/customers", { name: "Smith Builders" }, R1)).body.value;
    const r = await call(base, "POST", "/api/sales", { items: [line("A", 1, 10)], tender: "Card", customerId: c.id, bin: "1234567890" }, R1);
    assert.equal(r.body.value.customerName, "Smith Builders");
    assert.equal(r.body.value.bin, "1234567890");
    assert.equal(db.prepare("SELECT tax_id FROM customers").get().tax_id, "1234567890");
    assert.equal(db.prepare("SELECT customer_name, customer_tax_id FROM sales").get().customer_name, "Smith Builders");
  });
});

test("a cashier's discount is limited; a manager's is not (when sign-in is on)", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 50, price: 100 });
    await call(base, "POST", "/api/staff", { name: "Boss", role: "manager", pin: "482915" });
    await call(base, "POST", "/api/staff", { name: "Till", role: "cashier", pin: "739204" });
    const cur = (await call(base, "GET", "/api/settings")).body.settings;
    await call(base, "PUT", "/api/settings", { ...cur, requireSignIn: true });
    const staff = (await call(base, "GET", "/api/staff")).body.staff;
    const login = async (name, pin) => ({ Authorization: `Bearer ${(await call(base, "POST", "/api/login", { staffId: staff.find((s) => s.name === name).id, pin })).body.token}`, "X-Register": "R1" });
    const till = await login("Till", "739204");
    const boss = await login("Boss", "482915");
    assert.equal((await call(base, "POST", "/api/sales", { items: [line("A", 1, 100)], discount: 20, tender: "Card" })).status, 401);
    assert.equal((await call(base, "POST", "/api/sales", { items: [line("A", 1, 100)], discount: 20, tender: "Card" }, till)).status, 403);
    assert.equal((await call(base, "POST", "/api/sales", { items: [line("A", 1, 100)], discount: 11, tender: "Card" }, till)).status, 201, "10% of 110 is 11");
    const big = await call(base, "POST", "/api/sales", { items: [line("A", 1, 100)], discount: 50, tender: "Card" }, boss);
    assert.equal(big.status, 201);
    assert.equal(big.body.value.cashier, "Boss");
  });
});

test("a shop whose prices already include tax gets its own totals; a till still adding 10% is refused", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 10.5 });
    const cur = (await call(base, "GET", "/api/settings")).body.settings;
    const set = await call(base, "PUT", "/api/settings", {
      ...cur, setupComplete: true, shopName: "Corner Grocer", address: "1 Main St", phone: "555-0000",
      currencyName: "Dollar", currencySymbol: "$", taxes: [{ name: "GST", rate: 5 }], pricesIncludeTax: true, customerTaxIdLabel: "", receiptFooter: ""
    });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const ok = await call(base, "POST", "/api/sales", { items: [line("A", 2, 10.5)], tender: "Card", clientTotal: 21 }, R1);
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.value.total, 21);
    assert.equal(ok.body.value.subtotal, 20);
    assert.equal(ok.body.value.vat, 1);
    const old = await call(base, "POST", "/api/sales", { items: [line("A", 2, 10.5)], tender: "Card", clientTotal: 23.1 }, R1);
    assert.equal(old.status, 409);
    assert.equal(old.body.serverTotal, 21);
  });
});

test("the day's report rebuilt from the database rows matches the report, for all registers and for each", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 1000, price: 3.25, cost: 2.05 });
    await addItem(base, "B", { stock: 1000, price: 0.55, cost: 0.34 });
    await addItem(base, "C", { stock: 1000, price: 19.99, cost: 12 });
    let seed = 7;
    const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    for (let i = 0; i < 40; i++) {
      const items = ["A", "B", "C"].filter(() => rand() < 0.6).map((sku) => line(sku, Math.ceil(rand() * 9), { A: 3.25, B: 0.55, C: 19.99 }[sku]));
      if (!items.length) items.push(line("A", 1, 3.25));
      const tender = ["Cash", "Card", "Split"][Math.floor(rand() * 3)];
      const probe = tax.computeSale(items, 0, tax.LEGACY_CONFIG);
      const discount = rand() < 0.3 ? Math.round(rand() * probe.total * 5) / 100 : 0;
      const total = tax.computeSale(items, discount, tax.LEGACY_CONFIG).total;
      const body = { items, discount, tender, tendered: total + 20, cardAmount: Math.max(0.01, Math.floor(total * 40) / 100), clientTotal: total };
      const r = await call(base, "POST", "/api/sales", body, i % 3 ? R1 : R2);
      assert.equal(r.status, 201, JSON.stringify({ body, resp: r.body }));
    }
    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const rep = (await call(base, "GET", `/api/reports/daily?date=${today}`)).body.value;

    // Rebuild every number from the raw rows, a different way from the report.
    const sales = db.prepare("SELECT * FROM sales").all();
    let sub = 0, vat = 0, disc = 0, tot = 0, netEx = 0, netVat = 0;
    for (const s of sales) {
      const lines = db.prepare("SELECT * FROM sale_lines WHERE sale_id = ?").all(s.id);
      const pays = db.prepare("SELECT * FROM payments WHERE sale_id = ?").all(s.id);
      assert.equal(lines.reduce((a, l) => a + l.line_total_cents, 0), s.subtotal_cents, `${s.number} lines add up to the subtotal`);
      assert.equal(lines.reduce((a, l) => a + l.tax_cents, 0), s.tax_cents, `${s.number} line VAT adds up`);
      assert.equal(s.subtotal_cents + s.tax_cents - s.discount_cents, s.total_cents, `${s.number} total`);
      assert.equal(pays.reduce((a, p) => a + p.amount_cents, 0), s.total_cents, `${s.number} payments equal the total`);
      sub += s.subtotal_cents; vat += s.tax_cents; disc += s.discount_cents; tot += s.total_cents;
      const g = s.subtotal_cents + s.tax_cents;
      const ex = g > 0 ? Math.round(s.subtotal_cents * (s.total_cents / g)) : s.subtotal_cents;
      netEx += ex; netVat += s.total_cents - ex;
    }
    assert.equal(rep.saleCount, 40);
    assert.equal(rep.subtotalCents, sub);
    assert.equal(rep.taxCents, vat);
    assert.equal(rep.discountCents, disc);
    assert.equal(rep.totalCents, tot);
    assert.ok(Math.abs(rep.netSalesCents - netEx) <= 40, "net sales agrees (the report rounds each sale like the till)");
    assert.equal(rep.netSalesCents + rep.netVatCents, tot, "net sales plus net VAT is exactly the money taken");
    assert.equal(Object.values(rep.byMethodCents).reduce((a, b) => a + b, 0), tot, "cash plus card is exactly the money taken");
    const units = db.prepare("SELECT SUM(qty) AS u FROM sale_lines").get().u;
    assert.equal(rep.units, units);

    const r1 = (await call(base, "GET", `/api/reports/daily?date=${today}&register=R1`)).body.value;
    const r2 = (await call(base, "GET", `/api/reports/daily?date=${today}&register=R2`)).body.value;
    assert.equal(r1.saleCount + r2.saleCount, 40);
    assert.equal(r1.totalCents + r2.totalCents, tot);
    assert.equal(r1.netVatCents + r2.netVatCents, rep.netVatCents, "per-register VAT adds up to the shop's");
    const none = (await call(base, "GET", "/api/reports/daily?date=2001-01-01")).body.value;
    assert.equal(none.saleCount, 0);
    assert.equal((await call(base, "GET", "/api/reports/daily?date=nope")).status, 400);
    assert.equal((await call(base, "GET", `/api/reports/daily?date=${today}&register=ZZ`)).status, 404);
  });
});

test("sales history comes back oldest first and can be limited by date", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 100, price: 1 });
    for (let i = 0; i < 3; i++) await call(base, "POST", "/api/sales", { items: [line("A", 1, 1)], tender: "Card" }, R1);
    db.prepare("UPDATE sales SET at = '2020-01-01T12:00:00.000Z' WHERE number = 'R1-00001'").run();
    const recent = (await call(base, "GET", "/api/sales")).body.sales.map((s) => s.receiptNo);
    assert.deepEqual(recent, ["R1-00002", "R1-00003"], "the default is the last 60 days");
    const old = (await call(base, "GET", "/api/sales?from=2019-12-31&to=2020-01-02")).body.sales.map((s) => s.receiptNo);
    assert.deepEqual(old, ["R1-00001"]);
    assert.equal((await call(base, "GET", "/api/sales?limit=1")).body.sales.length, 1);
  });
});

test("an item sold by the foot: 12.5 ft is accepted, priced to the cent, and stock goes down by 12.5", async () => {
  await withServer(async ({ db, base }) => {
    const made = await call(base, "POST", "/api/products", { sku: "ROPE", name: "Rope per ft", stock: 100, price: 0.85, cost: 0.4, unit: "ft", barcode: "", category: "Rope" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    await call(base, "POST", "/api/shifts/open", { float: 50 }, R1);
    const sale = await call(base, "POST", "/api/sales", { items: [line("ROPE", 12.5, 0.85)], tender: "Cash", tendered: 20 }, R1);
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    assert.equal(stockOf(db, "ROPE"), 87.5);
    const row = db.prepare("SELECT total_cents FROM sales ORDER BY id DESC LIMIT 1").get();
    assert.equal(Number.isInteger(row.total_cents), true, "money is whole cents");
    assert.ok(Math.abs(row.total_cents - Math.round(12.5 * 0.85 * 1.1 * 100)) <= 1, `total ${row.total_cents} should be about 1169 cents ($10.63 + 10% VAT)`);
    // a quarter foot and a tiny amount do not break rounding
    const small = await call(base, "POST", "/api/sales", { items: [line("ROPE", 0.25, 0.85)], tender: "Cash", tendered: 5 }, R1);
    assert.equal(small.status, 201, JSON.stringify(small.body));
    assert.equal(stockOf(db, "ROPE"), 87.25);
  });
});
