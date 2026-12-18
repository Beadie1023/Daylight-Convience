const { test } = require("node:test");
const assert = require("node:assert/strict");
const { withServer } = require("./helpers");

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
async function addItem(base, sku, { stock = 10, price = 10 } = {}) {
  const r = await call(base, "POST", "/api/products", { sku, name: `Item ${sku}`, stock, price, cost: 4, barcode: "", category: "T" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
}
const reserve = (base, count, headers = R1) => call(base, "POST", "/api/receipt-numbers", { count }, headers);
const offlineSale = (base, receiptNo, extra = {}, headers = R1, at = new Date(Date.now() - 60000).toISOString()) =>
  call(base, "POST", "/api/sales", { tender: "Cash", tendered: 20, items: [line("A", 1, 10)], offline: { receiptNo, at }, clientRef: "ref-" + receiptNo, ...extra }, headers);
const stockOf = (db, sku) => db.prepare("SELECT stock FROM products WHERE sku = ?").get(sku).stock;

test("a register can be given receipt numbers ahead of time, from its own counter", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A");
    assert.equal((await reserve(base, 0)).status, 400);
    assert.equal((await reserve(base, 51)).status, 400);
    const a = await reserve(base, 3);
    assert.equal(a.status, 201);
    assert.deepEqual(a.body.value.numbers, ["R1-00001", "R1-00002", "R1-00003"]);
    // a normal sale on the same register carries on after the reserved block: no clash
    const s = await call(base, "POST", "/api/sales", { tender: "Cash", tendered: 20, items: [line("A", 1, 10)] }, R1);
    assert.equal(s.body.value.receiptNo, "R1-00004");
    const b = await reserve(base, 2, R2);
    assert.deepEqual(b.body.value.numbers, ["R2-00001", "R2-00002"]);
    assert.equal(db.prepare("SELECT COUNT(DISTINCT number) AS c FROM receipt_reservations").get().c, 5);
  });
});

test("a register cannot hoard numbers", async () => {
  await withServer(async ({ base }) => {
    assert.equal((await reserve(base, 50)).status, 201);
    assert.equal((await reserve(base, 50)).status, 201);
    assert.equal((await reserve(base, 1)).status, 409, "100 unused numbers is the limit");
  });
});

test("an offline sale is saved under its own number and time, stock goes down, audited as offline", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10 });
    const [n1] = (await reserve(base, 2)).body.value.numbers;
    const at = new Date(Date.now() - 3600 * 1000).toISOString();
    const r = await offlineSale(base, n1, { clientTotal: 11 }, R1, at);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.value.receiptNo, n1);
    assert.equal(r.body.value.at, at, "the sale keeps the time it really happened");
    assert.equal(r.body.value.offline, true);
    assert.equal(stockOf(db, "A"), 9);
    assert.equal(db.prepare("SELECT offline FROM sales").get().offline, 1);
    assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'offline sale sent'").get());
    assert.equal(db.prepare("SELECT used_sale_id FROM receipt_reservations WHERE number = ?").get(n1).used_sale_id != null, true);
    // sent again (the reply was lost): the same sale, not a second one
    const again = await offlineSale(base, n1, { clientTotal: 11 }, R1, at);
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sales").get().c, 1);
    assert.equal(stockOf(db, "A"), 9);
  });
});

test("an offline sale can never use a number it was not given, or one already used", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A");
    const [mine] = (await reserve(base, 1, R1)).body.value.numbers;
    const [theirs] = (await reserve(base, 1, R2)).body.value.numbers;
    assert.equal((await offlineSale(base, "R1-99999")).status, 409, "never handed out");
    assert.equal((await offlineSale(base, theirs, { clientRef: "x1" })).status, 409, "another register's number");
    assert.equal((await offlineSale(base, mine, { clientRef: "x2" })).status, 201);
    const reuse = await offlineSale(base, mine, { clientRef: "x3" });
    assert.equal(reuse.status, 409, "same number, different sale");
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sales").get().c, 1);
  });
});

test("an offline sale is saved even if stock ran out or the price changed, and a manager can see it", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 1 });
    const nums = (await reserve(base, 3)).body.value.numbers;
    assert.equal((await offlineSale(base, nums[0])).status, 201);
    // stock is now 0: an online sale would be refused, an offline one was already paid for
    const over = await offlineSale(base, nums[1], { clientTotal: 9.99 });
    assert.equal(over.status, 201, JSON.stringify(over.body));
    assert.equal(stockOf(db, "A"), 0, "stock never goes below zero");
    const audit = db.prepare("SELECT detail FROM audit_log WHERE action = 'offline sale sent' ORDER BY id DESC").get();
    assert.match(audit.detail, /charged_cents/, "the difference is recorded");
    const online = await call(base, "POST", "/api/sales", { tender: "Cash", tendered: 20, items: [line("A", 1, 10)] }, R1);
    assert.equal(online.status, 409, "normal sales still refuse to sell what is not there");
  });
});

test("offline sales with a bad time are refused", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A");
    const [n] = (await reserve(base, 1)).body.value.numbers;
    const future = new Date(Date.now() + 3600 * 1000).toISOString();
    assert.equal((await offlineSale(base, n, {}, R1, future)).status, 400);
    const old = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
    assert.equal((await offlineSale(base, n, {}, R1, old)).status, 400);
    assert.equal((await offlineSale(base, n, {}, R1, "nonsense")).status, 400);
    assert.equal((await offlineSale(base, "", {})).status, 400);
    assert.equal((await offlineSale(base, n)).status, 201, "the number is still free after the refusals");
  });
});

test("offline sales count in the drawer and the day's report on the time they happened", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A");
    const s = (await call(base, "POST", "/api/shifts/open", { float: 100 }, R1)).body.value.shift;
    const [n] = (await reserve(base, 1)).body.value.numbers;
    await new Promise((r) => setTimeout(r, 20));
    const at = new Date().toISOString(); // the sale happened after the drawer opened
    assert.equal((await offlineSale(base, n, {}, R1, at)).status, 201);
    const now = (await call(base, "GET", "/api/shifts", undefined, R1)).body.shifts.find((x) => x.id === s.id);
    assert.equal(now.expected, 111);
  });
});
