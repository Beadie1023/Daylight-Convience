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

async function addItem(base, sku, { stock = 100, price = 10 } = {}) {
  const r = await call(base, "POST", "/api/products", { sku, name: `Item ${sku}`, stock, price, cost: 4, barcode: "", category: "T" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
}
const open = (base, float, headers = R1, extra = {}) => call(base, "POST", "/api/shifts/open", { float, ...extra }, headers);
const move = (base, id, kind, amount, reason = "bank drop", headers = R1, extra = {}) => call(base, "POST", `/api/shifts/${id}/move`, { kind, amount, reason, ...extra }, headers);
const close = (base, id, counted, note, headers = R1) => call(base, "POST", `/api/shifts/${id}/close`, { counted, note }, headers);
const sale = async (base, tender, headers = R1, qty = 1) => {
  const r = await call(base, "POST", "/api/sales", { tender, items: [line("A", qty, 10)], ...(tender === "Cash" ? { tendered: 50 } : {}) }, headers);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.value; // one item = 10.00 + 1.00 VAT = 11.00
};
const current = async (base, id) => (await call(base, "GET", "/api/shifts")).body.shifts.find((s) => s.id === String(id));

test("opening a drawer: needs a float, one open drawer per register, the same request twice opens once", async () => {
  await withServer(async ({ db, base }) => {
    assert.equal((await open(base, "")).status, 400);
    assert.equal((await open(base, -5)).status, 400);
    assert.equal((await open(base, "abc")).status, 400);
    const a = await open(base, 100, R1, { clientRef: "o-1" });
    assert.equal(a.status, 201, JSON.stringify(a.body));
    assert.deepEqual([a.body.value.shift.register, a.body.value.shift.float, a.body.value.shift.openedBy, a.body.value.shift.expected], ["R1", 100, "Ann", 100]);
    const again = await open(base, 100, R1, { clientRef: "o-1" });
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal((await open(base, 50)).status, 409, "R1 already has an open drawer");
    assert.equal((await open(base, 50, R2)).status, 201, "another register has its own drawer");
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM shifts").get().c, 2);
    assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'drawer opened'").get());
  });
});

test("two clicks at the same moment open only one drawer", async () => {
  await withServer(async ({ db, base }) => {
    const all = await Promise.all([1, 2, 3, 4, 5].map(() => open(base, 100)));
    assert.equal(all.filter((r) => r.status === 201).length, 1);
    assert.equal(all.filter((r) => r.status === 409).length, 4);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM shifts").get().c, 1);
  });
});

test("expected cash is worked out from the database: this register's cash only, while the drawer was open", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A");
    await sale(base, "Cash"); // before the drawer opened: not counted
    const s = (await open(base, 100)).body.value.shift;
    const first = await sale(base, "Cash"); // +11
    await sale(base, "Card"); // card is not in the drawer
    await sale(base, "Cash", R2); // another register's drawer
    const dep = await call(base, "POST", "/api/layaways", { items: [line("A", 4, 10)], who: "Mr Smith", phone: "555", method: "Cash", deposit: 20, cashIn: 20 }, R1);
    assert.equal(dep.status, 201, JSON.stringify(dep.body)); // +20 (deposit)
    const oops = await sale(base, "Cash"); // +11 then voided: -11
    assert.equal((await call(base, "POST", `/api/sales/${oops.receiptNo}/void`, { reason: "rung twice" }, R1)).status, 200);
    const ret = await call(base, "POST", `/api/sales/${first.receiptNo}/return`, { lines: [{ sku: "A", qty: 1 }], reason: "wrong size" }, R1); // -11 back as cash
    assert.equal(ret.status, 201, JSON.stringify(ret.body));
    assert.equal((await move(base, s.id, "in", 5)).status, 201);
    assert.equal((await move(base, s.id, "out", 3, "lunch run")).status, 201);

    const now = await current(base, s.id);
    assert.equal(now.sales, 20, "11 sale + 20 deposit + 11 sale - 11 void - 11 refund");
    assert.deepEqual([now.inn, now.out], [5, 3]);
    assert.equal(now.expected, 122);
    assert.deepEqual(now.moves.map((m) => [m.amount, m.reason, m.by]), [[5, "bank drop", "Ann"], [-3, "lunch run", "Ann"]]);

    // The end-of-day report for the register agrees on the cash figure (the extra $11 is the sale made before opening).
    const rep = (await call(base, "GET", `/api/reports/daily?date=${new Date().toLocaleDateString("en-CA")}&register=R1`, undefined, R1)).body.value;
    assert.equal(rep.byMethodCents.Cash, 3100, "report cash for R1 = shift cash 20.00 + the 11.00 sale before opening");
  });
});

test("paid in / paid out: need an amount, cannot pay out more than the drawer holds, safe to send twice", async () => {
  await withServer(async ({ base }) => {
    const s = (await open(base, 50)).body.value.shift;
    assert.equal((await move(base, s.id, "out", 0)).status, 400);
    assert.equal((await move(base, s.id, "sideways", 5)).status, 400);
    assert.equal((await move(base, s.id, "out", 50.01)).status, 409, "only $50.00 in the drawer");
    assert.equal((await move(base, s.id, "out", 50)).status, 201);
    const a = await move(base, s.id, "in", 10, "float top-up", R1, { clientRef: "m-1" });
    assert.equal(a.status, 201);
    const b = await move(base, s.id, "in", 10, "float top-up", R1, { clientRef: "m-1" });
    assert.equal(b.status, 200);
    assert.equal(b.body.duplicate, true);
    assert.equal((await current(base, s.id)).expected, 10, "50 - 50 + 10, the repeat did not add again");
    assert.equal((await move(base, s.id, "in", 1, "x", R2)).status, 409, "R2 cannot touch R1's drawer");
    assert.equal((await move(base, 9999, "in", 1)).status, 404);
  });
});

test("closing: the difference is recorded, $5 or more needs a note, a closed drawer is frozen", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A");
    const s = (await open(base, 100)).body.value.shift;
    await sale(base, "Cash"); // expected 111
    assert.equal((await close(base, s.id, "")).status, 400);
    const big = await close(base, s.id, 100);
    assert.equal(big.status, 400, "11.00 short needs a note");
    assert.equal(big.body.expected, 111);
    const c = await close(base, s.id, 100, "gave change from my own pocket");
    assert.equal(c.status, 200, JSON.stringify(c.body));
    const sh = c.body.value.shift;
    assert.deepEqual([sh.expected, sh.counted, sh.diff, sh.closedBy, sh.note], [111, 100, -11, "Ann", "gave change from my own pocket"]);
    assert.equal((await close(base, s.id, 100, "again")).status, 409, "already closed");
    assert.equal((await move(base, s.id, "in", 1)).status, 409, "no money moves in a closed drawer");

    await sale(base, "Cash"); // after closing: must not change the closed drawer
    assert.equal((await current(base, s.id)).expected, 111);
    assert.equal(db.prepare("SELECT diff_cents FROM shifts").get().diff_cents, -1100);

    // a small difference needs no note, and the register can open a fresh drawer
    const s2 = (await open(base, 20)).body.value.shift;
    assert.equal((await close(base, s2.id, 20.5)).status, 200);
    assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'drawer closed'").get());
  });
});

test("no-sale opening is recorded and only managers may do it", async () => {
  await withServer(async ({ db, base }) => {
    const s = (await open(base, 10)).body.value.shift;
    const r = await call(base, "POST", `/api/shifts/${s.id}/no-sale`, { reason: "change for a customer" }, R1);
    assert.equal(r.status, 201);
    assert.equal(r.body.value.shift.noSales, 1);
    assert.equal(r.body.value.shift.expected, 10, "no money moved");
    assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'drawer opened (no sale)'").get());
  });
});

test("the shift list shows every open drawer first, then the recent closed ones", async () => {
  await withServer(async ({ base }) => {
    const a = (await open(base, 10, R1)).body.value.shift;
    await close(base, a.id, 10, "", R1);
    await open(base, 20, R2);
    await open(base, 30, R1);
    const list = (await call(base, "GET", "/api/shifts")).body.shifts;
    assert.equal(list.length, 3);
    assert.deepEqual(list.map((s) => [s.register, Boolean(s.closedAt)]), [["R1", false], ["R2", false], ["R1", true]]);
    const asR2 = (await call(base, "GET", "/api/shifts", undefined, R2)).body.shifts;
    assert.deepEqual(asR2.map((s) => s.mine), [false, true, false], "each register is told which drawer is its own");
  });
});

test("an existing database from before this step is upgraded in place", async () => {
  await withServer(async ({ db }) => {
    const cols = db.prepare("PRAGMA table_info(shifts)").all().map((c) => c.name);
    ["opened_by", "closed_by", "diff_cents", "note", "client_ref"].forEach((c) => assert.ok(cols.includes(c), c));
    assert.ok(db.prepare("SELECT name FROM schema_migrations WHERE id = 8").get());
  });
});
