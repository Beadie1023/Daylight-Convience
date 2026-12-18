const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { withServer } = require("./helpers");
const tax = require("../tax");
const { minDepositCents, localDate } = require("../layaway");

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

async function addItem(base, sku, { stock = 100, price = 10, cost = 4, unit = "" } = {}) {
  const r = await call(base, "POST", "/api/products", { sku, name: `Item ${sku}`, stock, price, cost, unit, barcode: "", category: "T" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
}
const stockOf = (db, sku) => db.prepare("SELECT stock FROM products WHERE sku = ?").get(sku).stock;
const lay = (base, extra = {}, headers = R1) => call(base, "POST", "/api/layaways", {
  items: [line("A", 4, 10)], who: "Mr Smith", phone: "555-0100", method: "Cash", deposit: 20, cashIn: 50, ...extra
}, headers); // 4 x 10 = 40 + 4 VAT = 44.00, minimum deposit 20% = 8.80
async function make(base, extra = {}, headers = R1) {
  const r = await lay(base, extra, headers);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.value.layaway;
}
const pay = (base, no, amount, method = "Card", extra = {}, headers = R1) => call(base, "POST", `/api/layaways/${no}/payment`, { amount, method, ...extra }, headers);
const complete = (base, no, headers = R1) => call(base, "POST", `/api/layaways/${no}/complete`, {}, headers);
const cancel = (base, no, body = { reason: "Changed mind" }, headers = R1) => call(base, "POST", `/api/layaways/${no}/cancel`, body, headers);

test("the smallest deposit follows the till's rule: a percentage of the total, rounded up to the cent", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "..", "app.js"), "utf8");
  assert.ok(src.includes("const minDep = r2(Math.ceil(t.total * pol.depositPct) / 100);"), "the till's formula is still what this test copies");
  let seed = 5;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  let differ = 0;
  const N = 20000;
  for (let i = 0; i < N; i++) {
    const total = tax.r2(Math.round(rand() * 500000) / 100 + 0.01);
    const pct = Math.floor(rand() * 100);
    const till = Math.round(tax.r2(Math.ceil(total * pct) / 100) * 100);
    const mine = minDepositCents(Math.round(total * 100), pct);
    // The server uses exact arithmetic. The till's decimal arithmetic occasionally lands a hair above a whole cent
    // and rounds up one cent too far, so the server may be a cent LOWER than the till, never higher or further off.
    assert.ok(mine === till || mine === till - 1, `total ${total} at ${pct}%: server ${mine}, till ${till}`);
    if (mine !== till) differ += 1;
  }
  assert.ok(differ / N < 0.005, `the two agree almost always (${differ} of ${N} differ)`);
  assert.equal(minDepositCents(4400, 20), 880);
  assert.equal(minDepositCents(4400, 0), 0);
  assert.equal(minDepositCents(1, 20), 1, "always rounds up");
});

test("a new layaway: deposit taken, items set aside, numbered, due date set, audited", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 10 });
    const r = await lay(base, { clientTotal: 44 });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const l = r.body.value.layaway;
    assert.equal(l.no, "R1-L00001");
    assert.equal(l.status, "open");
    assert.equal(l.total, 44);
    assert.equal(l.who, "Mr Smith");
    assert.equal(l.by, "Ann");
    assert.equal(l.payments.length, 1);
    assert.deepEqual([l.payments[0].method, l.payments[0].amount, l.payments[0].tendered, l.payments[0].change], ["Cash", 20, 50, 30]);
    const due = new Date(); due.setDate(due.getDate() + 60);
    assert.equal(l.due, localDate(due));
    assert.equal(stockOf(db, "A"), 6);
    assert.deepEqual(r.body.value.updated.map((u) => [u.sku, u.stock]), [["A", 6]]);
    const row = db.prepare("SELECT * FROM layaways").get();
    assert.deepEqual([row.total_cents, row.paid_cents], [4400, 2000]);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sales").get().c, 0, "no sale yet");
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'layaway created'").get().c, 1);
    assert.equal((await call(base, "GET", "/api/layaways")).body.layaways.length, 1);
  });
});

test("layaway rules: minimum deposit, not the whole amount, names, cash, method", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 10 });
    const cases = [
      [{ deposit: 8.79, method: "Card" }, 400], // minimum is 8.80
      [{ deposit: 44, method: "Card" }, 400],
      [{ deposit: 50, method: "Card" }, 400],
      [{ deposit: 0, method: "Card" }, 400],
      [{ who: " " }, 400],
      [{ phone: "" }, 400],
      [{ method: "Cheque" }, 400],
      [{ deposit: 20, method: "Cash", cashIn: 19 }, 400],
      [{ items: [] }, 400],
      [{ clientTotal: 40 }, 409]
    ];
    for (const [extra, status] of cases) assert.equal((await lay(base, extra)).status, status, JSON.stringify(extra));
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM layaways").get().c, 0);
    assert.equal(stockOf(db, "A"), 10, "nothing was set aside");
    assert.equal((await lay(base, { deposit: 8.8, method: "Card" })).status, 201, "exactly the minimum is allowed");
  });
});

test("the shop's layaway policy comes from settings", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A", { stock: 10, price: 10 });
    const cur = (await call(base, "GET", "/api/settings")).body.settings;
    assert.deepEqual([cur.layawayDepositPct, cur.layawayTermDays, cur.layawayCancelFeePct], [20, 60, 10]);
    await call(base, "PUT", "/api/settings", { ...cur, layawayDepositPct: 50, layawayTermDays: 30 });
    assert.equal((await lay(base, { deposit: 21, method: "Card" })).status, 400, "50% of 44 is 22");
    const ok = await lay(base, { deposit: 22, method: "Card" });
    assert.equal(ok.status, 201);
    const due = new Date(); due.setDate(due.getDate() + 30);
    assert.equal(ok.body.value.layaway.due, localDate(due), "the default hold is now 30 days");
    const custom = await lay(base, { deposit: 22, method: "Card", days: 7 });
    const d7 = new Date(); d7.setDate(d7.getDate() + 7);
    assert.equal(custom.body.value.layaway.due, localDate(d7));
  });
});

test("a layaway sets the stock aside the same way a sale takes it: blocked when short, one winner for the last item", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 3, price: 10 });
    assert.equal((await lay(base, { deposit: 9, method: "Card" })).status, 409, "needs 4, has 3");
    assert.equal(stockOf(db, "A"), 3);
    await addItem(base, "L", { stock: 1, price: 10 });
    const body = { items: [line("L", 1, 10)], who: "X", phone: "1", method: "Card", deposit: 3 };
    const [a, b] = await Promise.all([
      call(base, "POST", "/api/layaways", body, R1),
      call(base, "POST", "/api/sales", { items: [line("L", 1, 10)], tender: "Card" }, R2)
    ]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    assert.equal(stockOf(db, "L"), 0);
  });
});

test("payments: part and final, no overpaying, sending twice counts once", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 10 });
    const l = await make(base, { deposit: 20, method: "Card" }); // 24 left
    assert.equal((await pay(base, l.no, 24.01)).status, 400);
    assert.equal((await pay(base, l.no, 0)).status, 400);
    assert.equal((await pay(base, l.no, 5, "Cash", { cashIn: 4 })).status, 400);
    const p1 = await pay(base, l.no, 10, "Cash", { cashIn: 20, clientRef: "p-1" });
    assert.equal(p1.status, 201);
    assert.equal(p1.body.value.layaway.payments.length, 2);
    assert.deepEqual([p1.body.value.layaway.payments[1].tendered, p1.body.value.layaway.payments[1].change], [20, 10]);
    const again = await pay(base, l.no, 10, "Cash", { cashIn: 20, clientRef: "p-1" });
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(db.prepare("SELECT paid_cents FROM layaways").get().paid_cents, 3000, "counted once");
    assert.equal((await pay(base, l.no, 14, "Card")).status, 201);
    assert.equal(db.prepare("SELECT paid_cents, total_cents FROM layaways").get().paid_cents, 4400);
    assert.equal((await pay(base, l.no, 1, "Card")).status, 400, "nothing left to pay");
    assert.equal((await pay(base, "NOPE", 1)).status, 404);
  });
});

test("two registers paying the last balance at the same moment: it is paid once", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 10 });
    const l = await make(base, { deposit: 20, method: "Card" });
    const [x, y] = await Promise.all([pay(base, l.no, 24, "Card", {}, R1), pay(base, l.no, 24, "Cash", { cashIn: 24 }, R2)]);
    assert.deepEqual([x.status, y.status].sort(), [201, 400]);
    assert.equal(db.prepare("SELECT paid_cents FROM layaways").get().paid_cents, 4400);
  });
});

test("completing a layaway: needs it paid in full, makes one sale, stock untouched, payments flagged as earlier", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 10, cost: 4 });
    const l = await make(base, { deposit: 20, method: "Card" });
    assert.equal((await complete(base, l.no)).status, 409, "still 24 to pay");
    await pay(base, l.no, 24, "Cash", { cashIn: 30 });
    assert.equal(stockOf(db, "A"), 6);
    const c = await complete(base, l.no, R2);
    assert.equal(c.status, 201, JSON.stringify(c.body));
    const sale = c.body.value.sale;
    assert.equal(sale.receiptNo, "R2-00001");
    assert.equal(sale.tender, "Layaway");
    assert.equal(sale.total, 44);
    assert.equal(sale.layawayNo, l.no);
    assert.deepEqual(sale.payments.map((p) => [p.method, p.amount, p.earlier]), [["Card", 20, true], ["Cash", 24, true]]);
    assert.equal(c.body.value.layaway.status, "completed");
    assert.equal(c.body.value.layaway.saleReceipt, "R2-00001");
    assert.equal(stockOf(db, "A"), 6, "the stock was already set aside");
    const rows = db.prepare("SELECT * FROM sales").all();
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].total_cents, rows[0].tax_cents, rows[0].subtotal_cents], [4400, 400, 4000]);
    assert.deepEqual(db.prepare("SELECT method, amount_cents, earlier FROM payments ORDER BY id").all().map((p) => [p.method, p.amount_cents, p.earlier]), [["Card", 2000, 1], ["Cash", 2400, 1]]);
    assert.equal(db.prepare("SELECT cost_cents FROM sale_lines").get().cost_cents, 400);
    // completing again (or from the other register at the same time) returns the same sale
    const again = await complete(base, l.no, R1);
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(again.body.value.sale.receiptNo, "R2-00001");
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sales").get().c, 1);
    assert.equal((await pay(base, l.no, 1)).status, 409);
    assert.equal((await cancel(base, l.no)).status, 409);
    const list = (await call(base, "GET", "/api/sales")).body.sales;
    assert.equal(list[0].layawayNo, l.no);
  });
});

test("two registers completing the same layaway at once make one sale", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 10 });
    const l = await make(base, { deposit: 20, method: "Card" });
    await pay(base, l.no, 24, "Card");
    const [x, y] = await Promise.all([complete(base, l.no, R1), complete(base, l.no, R2)]);
    assert.deepEqual([x.status, y.status].sort(), [200, 201]);
    assert.equal(x.body.value.sale.receiptNo, y.body.value.sale.receiptNo);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sales").get().c, 1);
  });
});

test("cancelling: the fee is kept, the rest goes back the way it was paid, the items go back in stock", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 10 });
    const l = await make(base, { deposit: 20, method: "Card" });
    await pay(base, l.no, 10, "Cash", { cashIn: 10 }); // paid 30: card 20, cash 10
    const c = await cancel(base, l.no, { reason: "Customer moved away" }, R2);
    assert.equal(c.status, 200, JSON.stringify(c.body));
    const out = c.body.value.layaway;
    assert.equal(out.status, "cancelled");
    assert.equal(out.cancel.fee, 3, "10% of 30");
    assert.equal(out.cancel.refund, 27);
    assert.deepEqual(out.cancel.pay, [{ method: "Card", amount: 18 }, { method: "Cash", amount: 9 }]);
    assert.equal(out.cancel.by, "Bea");
    assert.equal(out.cancel.register, "R2");
    assert.equal(stockOf(db, "A"), 10);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'layaway cancelled'").get().c, 1);
    assert.equal((await pay(base, l.no, 1)).status, 409);
    assert.equal((await cancel(base, l.no)).status, 409);
    assert.equal((await complete(base, l.no)).status, 409);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM layaways").get().c, 1, "still on record");
  });
});

test("a manager can choose a different fee, but never more than was paid", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A", { stock: 20, price: 10 });
    const a = await make(base, { deposit: 20, method: "Card" });
    const b = await make(base, { deposit: 20, method: "Card" });
    const c = await make(base, { deposit: 20, method: "Card" });
    assert.equal((await cancel(base, a.no, { reason: "x", fee: 0 })).body.value.layaway.cancel.refund, 20);
    assert.equal((await cancel(base, b.no, { reason: "x", fee: 999 })).body.value.layaway.cancel.fee, 20);
    const full = (await cancel(base, c.no, { reason: "x", fee: 999 })).body.value.layaway.cancel;
    assert.equal(full.refund, 0);
    assert.deepEqual(full.pay, []);
  });
});

test("extending a layaway moves its due date", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 10 });
    const l = await make(base, { deposit: 20, method: "Card", days: 5 });
    const x = await call(base, "POST", `/api/layaways/${l.no}/extend`, { days: 30 }, R1);
    assert.equal(x.status, 200);
    const due = new Date(); due.setDate(due.getDate() + 30);
    assert.equal(x.body.value.layaway.due, localDate(due));
    assert.equal((await call(base, "POST", `/api/layaways/${l.no}/extend`, { days: 0 }, R1)).status, 400);
    assert.equal((await call(base, "POST", `/api/layaways/${l.no}/extend`, { days: 400 }, R1)).status, 400);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'layaway extended'").get().c, 1);
  });
});

test("cashiers can take a layaway and payments; only managers cancel or extend (when sign-in is on)", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A", { stock: 30, price: 100 });
    await call(base, "POST", "/api/staff", { name: "Boss", role: "manager", pin: "482915" });
    await call(base, "POST", "/api/staff", { name: "Till", role: "cashier", pin: "739204" });
    const cur = (await call(base, "GET", "/api/settings")).body.settings;
    await call(base, "PUT", "/api/settings", { ...cur, requireSignIn: true });
    const staff = (await call(base, "GET", "/api/staff")).body.staff;
    const login = async (n, pin) => ({ Authorization: `Bearer ${(await call(base, "POST", "/api/login", { staffId: staff.find((x) => x.name === n).id, pin })).body.token}`, "X-Register": "R1" });
    const till = await login("Till", "739204");
    const boss = await login("Boss", "482915");
    const body = { items: [line("A", 1, 100)], who: "Z", phone: "1", method: "Card", deposit: 30 };
    assert.equal((await call(base, "POST", "/api/layaways", body, {})).status, 401);
    assert.equal((await call(base, "POST", "/api/layaways", { ...body, discount: 50 }, till)).status, 403, "the cashier's discount limit applies");
    const made = await call(base, "POST", "/api/layaways", body, till);
    assert.equal(made.status, 201);
    assert.equal(made.body.value.layaway.by, "Till");
    const no = made.body.value.layaway.no;
    assert.equal((await pay(base, no, 10, "Card", {}, till)).status, 201);
    assert.equal((await cancel(base, no, { reason: "x" }, till)).status, 403);
    assert.equal((await call(base, "POST", `/api/layaways/${no}/extend`, { days: 5 }, till)).status, 403);
    assert.equal((await call(base, "GET", "/api/layaways", undefined, till)).status, 200);
    assert.equal((await cancel(base, no, { reason: "x" }, boss)).status, 200);
  });
});

test("a completed layaway sale can be returned or voided, and refunds go back by how it was paid", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, price: 10 });
    const l = await make(base, { deposit: 20, method: "Card" });
    await pay(base, l.no, 24, "Cash", { cashIn: 24 });
    const sale = (await complete(base, l.no)).body.value.sale; // paid: card 20, cash 24 of 44
    const r = await call(base, "POST", `/api/sales/${sale.receiptNo}/return`, { lines: [{ sku: "A", qty: 2 }], reason: "Half back" }, R1);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.value.return.refund, 22);
    assert.deepEqual(r.body.value.return.pay.map((p) => [p.method, p.amount]), [["Card", 10], ["Cash", 12]]);
    assert.equal(stockOf(db, "A"), 8);
  });
});

const dayOf = (d) => localDate(d);

test("the day's report: layaway money counts on the day it moves, and the sale on the day it is completed", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 100, price: 10, cost: 4 });
    const yesterday = new Date(Date.now() - 24 * 3600 * 1000);
    const ago = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    // L1: deposit yesterday, finished today. L2: deposit yesterday, cancelled today. L3: all today at R2.
    const l1 = await make(base, { deposit: 20, method: "Card" });
    const l2 = await make(base, { deposit: 20, method: "Cash", cashIn: 20 });
    db.prepare("UPDATE layaway_payments SET created_at = ?").run(ago);
    db.prepare("UPDATE layaways SET created_at = ?").run(ago);
    await pay(base, l1.no, 24, "Cash", { cashIn: 24 });
    await complete(base, l1.no);
    await cancel(base, l2.no, { reason: "no longer needed" });
    const l3 = await make(base, { deposit: 10, method: "Cash", cashIn: 10 }, R2);
    await call(base, "POST", "/api/sales", { items: [line("A", 1, 10)], tender: "Cash", tendered: 20 }, R2);

    const today = dayOf(new Date());
    const rep = (await call(base, "GET", `/api/reports/daily?date=${today}`)).body.value;
    const yRep = (await call(base, "GET", `/api/reports/daily?date=${dayOf(yesterday)}`)).body.value;

    // yesterday: only the two deposits (card 20, cash 20); no sales
    assert.equal(yRep.saleCount, 0);
    assert.equal(yRep.layawayInCents, 4000);
    assert.deepEqual(yRep.byMethodCents, { Card: 2000, Cash: 2000 });

    // today: the completed layaway (44.00) and the 11.00 sale are the day's sales
    assert.equal(rep.saleCount, 2);
    assert.equal(rep.totalCents, 4400 + 1100);
    // money moved today, rebuilt from the raw rows
    const cashIn = 1100 /* the sale, tendered 20, kept 11 */ + 2400 /* l1 final payment */ + 1000 /* l3 deposit */;
    const cashOut = 1800 /* l2 refund: 90% of 20, all by cash */ - 0;
    assert.equal(rep.byMethodCents.Cash, cashIn - cashOut, "cash: today's takings less the l2 refund");
    assert.equal(rep.byMethodCents.Card || 0, 0, "the layaway's earlier card payment is not counted again today");
    assert.equal(rep.layawayInCents, 2400 + 1000);
    assert.equal(rep.layawayOutCents, 1800);
    // identity: money by method = new takings on sales + layaway in - layaway out - refunds
    const saleNew = db.prepare("SELECT COALESCE(SUM(amount_cents),0) AS c FROM payments WHERE earlier = 0").get().c;
    assert.equal(Object.values(rep.byMethodCents).reduce((a, b) => a + b, 0), saleNew + rep.layawayInCents - rep.layawayOutCents);
    // each register
    const r2 = (await call(base, "GET", `/api/reports/daily?date=${today}&register=R2`)).body.value;
    const r1 = (await call(base, "GET", `/api/reports/daily?date=${today}&register=R1`)).body.value;
    for (const k of ["Cash", "Card"]) assert.equal((r1.byMethodCents[k] || 0) + (r2.byMethodCents[k] || 0), rep.byMethodCents[k] || 0);
    assert.equal(r1.layawayInCents + r2.layawayInCents, rep.layawayInCents);
    assert.equal(r2.layawayInCents, 1000);
    assert.equal(l3.status, "open");
  });
});
