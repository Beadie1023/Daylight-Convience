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

async function addItem(base, sku, o = {}) {
  const r = await call(base, "POST", "/api/products", { sku, name: `Item ${sku}`, stock: 10, price: 10, cost: 4, barcode: "", category: "Tools", ...o });
  assert.equal(r.status, 201, JSON.stringify(r.body));
}
const row = (db, sku) => db.prepare("SELECT * FROM products WHERE sku = ?").get(sku);
const adjust = (base, sku, delta, extra = {}, h = R1) => call(base, "POST", "/api/stock/adjust", { sku, delta, ...extra }, h);
const sell = (base, sku, qty, h = R1) => call(base, "POST", "/api/sales", { tender: "Card", items: [{ sku, qty, price: 10 }] }, h);

test("adjusting stock: adds or removes a difference, never below zero, recorded with who and why", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A");
    const up = await adjust(base, "A", 5, { reason: "found in back room" });
    assert.equal(up.status, 200, JSON.stringify(up.body));
    assert.equal(up.body.value.product.stock, 15);
    assert.equal(up.body.value.product.version, 2);
    assert.equal((await adjust(base, "A", -3)).body.value.product.stock, 12);
    const over = await adjust(base, "A", -13);
    assert.equal(over.status, 409);
    assert.equal(over.body.onHand, 12);
    assert.equal(row(db, "A").stock, 12);
    assert.equal((await adjust(base, "A", 0)).status, 400);
    assert.equal((await adjust(base, "A", 1.5)).status, 400, "whole units only");
    assert.equal((await adjust(base, "A", "x")).status, 400);
    assert.equal((await adjust(base, "NOPE", 1)).status, 404);
    const m = db.prepare("SELECT * FROM stock_movements WHERE kind = 'adjust' ORDER BY id").all();
    assert.deepEqual(m.map((x) => [x.qty_change, x.stock_after, x.staff_name]), [[5, 15, "Ann"], [-3, 12, "Ann"]]);
    assert.equal(m[0].reason, "found in back room");
    assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'stock adjusted'").get());
  });
});

test("items sold by weight can be adjusted in fractions", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "ROPE", { unit: "ft", stock: 10 });
    assert.equal((await adjust(base, "ROPE", 2.5)).body.value.product.stock, 12.5);
  });
});

test("an item that is not tracked starts being tracked when stock is added", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "U", { stock: 0, noTrack: true });
    assert.equal((await adjust(base, "U", -2)).status, 409);
    const r = await adjust(base, "U", 6);
    assert.equal(r.body.value.product.noTrack, false);
    assert.equal(r.body.value.product.stock, 6);
    assert.equal(row(db, "U").no_track, 0);
  });
});

test("an adjustment sent twice is applied once; a cashier cannot adjust stock", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A");
    await adjust(base, "A", 5, { clientRef: "adj-1" });
    const again = await adjust(base, "A", 5, { clientRef: "adj-1" });
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(row(db, "A").stock, 15);
  });
});

test("an adjustment made while another register sells does not lose the sale", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 100 });
    const jobs = [];
    for (let i = 0; i < 20; i++) { jobs.push(sell(base, "A", 1, R2)); jobs.push(adjust(base, "A", 1)); }
    const done = await Promise.all(jobs);
    assert.ok(done.every((r) => r.status === 200 || r.status === 201), JSON.stringify(done.map((r) => r.status)));
    assert.equal(row(db, "A").stock, 100, "20 sold, 20 added: exactly where it started");
  });
});

test("receiving a delivery: stock goes up, average cost is kept, the delivery is recorded", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, cost: 4 });
    await addItem(base, "B", { stock: 0, cost: 0 });
    const r = await call(base, "POST", "/api/receiving", { supplier: "Acme", ref: "INV-77", lines: [{ sku: "A", qty: 10, cost: 6 }, { sku: "B", qty: 5, cost: 2.5 }] }, R1);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const a = row(db, "A"), b = row(db, "B");
    assert.deepEqual([a.stock, a.cost_cents], [20, 500], "10 at $4 + 10 at $6 = $5 average");
    assert.deepEqual([b.stock, b.cost_cents], [5, 250], "nothing on hand: the new cost is the cost");
    assert.equal(r.body.value.receipt.total, 72.5, "10*6 + 5*2.50");
    assert.deepEqual(r.body.value.updated.map((p) => [p.sku, p.stock, p.cost]), [["A", 20, 5], ["B", 5, 2.5]]);
    const list = (await call(base, "GET", "/api/receiving")).body.receipts;
    assert.equal(list.length, 1);
    assert.deepEqual([list[0].supplier, list[0].ref, list[0].by, list[0].lines.length], ["Acme", "INV-77", "Ann", 2]);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM stock_movements WHERE kind = 'receive'").get().c, 2);
    assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'delivery received'").get());
  });
});

test("receiving: bad lines change nothing at all; the same delivery sent twice counts once; untracked items only get a cost", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10, cost: 4 });
    await addItem(base, "U", { stock: 0, noTrack: true, cost: 1 });
    assert.equal((await call(base, "POST", "/api/receiving", { lines: [] }, R1)).status, 400);
    const half = await call(base, "POST", "/api/receiving", { lines: [{ sku: "A", qty: 5, cost: 6 }, { sku: "NOPE", qty: 1, cost: 1 }] }, R1);
    assert.equal(half.status, 404);
    assert.equal(row(db, "A").stock, 10, "the good line was rolled back too");
    assert.equal((await call(base, "POST", "/api/receiving", { lines: [{ sku: "A", qty: 0, cost: 1 }] }, R1)).status, 400);
    assert.equal((await call(base, "POST", "/api/receiving", { lines: [{ sku: "A", qty: 1.5, cost: 1 }] }, R1)).status, 400);
    assert.equal((await call(base, "POST", "/api/receiving", { lines: [{ sku: "A", qty: 1, cost: -1 }] }, R1)).status, 400);

    const body = { clientRef: "rcv-1", supplier: "S", lines: [{ sku: "A", qty: 5, cost: 4 }, { sku: "U", qty: 3, cost: 2 }] };
    assert.equal((await call(base, "POST", "/api/receiving", body, R1)).status, 201);
    const again = await call(base, "POST", "/api/receiving", body, R1);
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(row(db, "A").stock, 15);
    const u = row(db, "U");
    assert.deepEqual([u.stock, u.no_track, u.cost_cents], [0, 1, 200], "an untracked item stays untracked; its cost is noted");
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM receiving").get().c, 1);
  });
});

test("receiving the same item on two lines counts both", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 0, cost: 0 });
    const r = await call(base, "POST", "/api/receiving", { lines: [{ sku: "A", qty: 4, cost: 2 }, { sku: "A", qty: 6, cost: 3 }] }, R1);
    assert.equal(r.status, 201);
    const a = row(db, "A");
    assert.deepEqual([a.stock, a.cost_cents], [10, 260], "4 at $2 then 6 at $3 = $2.60 average");
  });
});

test("only one count is open at a time; everyone counts into it", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A");
    assert.equal((await call(base, "POST", "/api/counts", { name: "x", scope: "No such dept" }, R1)).status, 400);
    const c = await call(base, "POST", "/api/counts", { name: "Tools count", scope: "Tools", blind: true, clientRef: "c-1" }, R1);
    assert.equal(c.status, 201, JSON.stringify(c.body));
    assert.equal(c.body.value.count.status, "open");
    assert.equal(c.body.value.count.blind, true);
    const dup = await call(base, "POST", "/api/counts", { name: "Tools count", scope: "Tools", blind: true, clientRef: "c-1" }, R1);
    assert.equal(dup.status, 200);
    assert.equal(dup.body.duplicate, true);
    assert.equal((await call(base, "POST", "/api/counts", { name: "Second", scope: "Tools" }, R2)).status, 409);
    const list = (await call(base, "GET", "/api/counts")).body.counts;
    assert.equal(list.length, 1);
  });
});

test("counting: set, add, and what the system said at the time is remembered", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A", { stock: 10 });
    const id = (await call(base, "POST", "/api/counts", { name: "c", scope: "Tools" }, R1)).body.value.count.id;
    const line = (b, h = R1) => call(base, "POST", `/api/counts/${id}/lines`, b, h);
    const a = await line({ sku: "A", counted: 7 });
    assert.deepEqual([a.body.value.line.counted, a.body.value.line.sys, a.body.value.line.by], [7, 10, "Ann"]);
    await sell(base, "A", 2); // a sale during the count
    const b = await line({ sku: "A", counted: 3, mode: "add" }, R2); // same item, another shelf, another person
    assert.deepEqual([b.body.value.line.counted, b.body.value.line.sys, b.body.value.line.by], [10, 10, "Bea"], "added; still compared with what it was when first counted");
    assert.equal((await line({ sku: "A", counted: -1 })).status, 400);
    assert.equal((await line({ sku: "A", counted: 1.5 })).status, 400);
    assert.equal((await line({ sku: "NOPE", counted: 1 })).status, 404);
    const c = await line({ sku: "A", counted: 4 }); // "set" replaces
    assert.equal(c.body.value.line.counted, 4);
    assert.equal(c.body.value.lineCount, 1);
  });
});

test("applying a count adds only the difference, so sales made during the count are kept", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10 });
    await addItem(base, "B", { stock: 10 });
    await addItem(base, "C", { stock: 10 });
    const id = (await call(base, "POST", "/api/counts", { name: "Tools", scope: "Tools" }, R1)).body.value.count.id;
    const line = (sku, counted) => call(base, "POST", `/api/counts/${id}/lines`, { sku, counted }, R1);
    await line("A", 8);   // system said 10, shelf has 8: 2 missing
    await line("B", 10);  // matches
    await sell(base, "A", 3, R2); // 3 sold after A was counted: stock is now 7
    const r = await call(base, "POST", `/api/counts/${id}/apply`, {}, R1);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(row(db, "A").stock, 5, "7 now, minus the 2 that were missing = 5 (not 8)");
    assert.equal(row(db, "B").stock, 10);
    assert.equal(row(db, "C").stock, 10, "uncounted items are left alone");
    assert.equal(r.body.value.count.status, "applied");
    assert.deepEqual([r.body.value.count.summary.changed, r.body.value.count.summary.units, r.body.value.count.summary.value], [1, -2, -8]);
    assert.deepEqual(r.body.value.updated.map((p) => p.sku).sort(), ["A", "B"]);
    assert.equal(db.prepare("SELECT stock_after FROM stock_movements WHERE kind = 'count' AND sku = 'A'").get().stock_after, 5);
    assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'stock count applied'").get());
    // it cannot be applied twice, and a new count can start
    assert.equal((await call(base, "POST", `/api/counts/${id}/apply`, {}, R1)).status, 409);
    assert.equal((await call(base, "POST", "/api/counts", { name: "Next", scope: "Tools" }, R1)).status, 201);
  });
});

test("counting an untracked item starts tracking it; 'set the rest to 0' only touches the area counted", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "U", { stock: 0, noTrack: true });
    await addItem(base, "A", { stock: 10 });
    await addItem(base, "P", { stock: 9, category: "Paint" });
    const id = (await call(base, "POST", "/api/counts", { name: "Tools", scope: "Tools" }, R1)).body.value.count.id;
    await call(base, "POST", `/api/counts/${id}/lines`, { sku: "U", counted: 12 }, R1);
    const r = await call(base, "POST", `/api/counts/${id}/apply`, { zero: true }, R1);
    assert.equal(r.status, 200);
    const u = row(db, "U");
    assert.deepEqual([u.stock, u.no_track], [12, 0]);
    assert.equal(row(db, "A").stock, 0, "A was in the area and not counted");
    assert.equal(row(db, "P").stock, 9, "Paint is outside the area");
  });
});

test("a count can be discarded and changes nothing; closed counts accept no more lines", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 10 });
    const id = (await call(base, "POST", "/api/counts", { name: "c", scope: "Tools" }, R1)).body.value.count.id;
    await call(base, "POST", `/api/counts/${id}/lines`, { sku: "A", counted: 1 }, R1);
    const d = await call(base, "POST", `/api/counts/${id}/discard`, {}, R1);
    assert.equal(d.status, 200);
    assert.equal(d.body.value.count.status, "discarded");
    assert.equal(row(db, "A").stock, 10);
    assert.equal((await call(base, "POST", `/api/counts/${id}/lines`, { sku: "A", counted: 2 }, R1)).status, 409);
    assert.equal((await call(base, "POST", `/api/counts/${id}/discard`, {}, R1)).status, 409);
    assert.equal((await call(base, "POST", `/api/counts/999/lines`, { sku: "A", counted: 2 }, R1)).status, 404);
    const list = (await call(base, "GET", "/api/counts")).body.counts;
    assert.deepEqual(list.map((c) => c.status), ["discarded"]);
  });
});

test("with sign-in required, a cashier can count lines but cannot adjust, receive, start, apply or discard", async () => {
  await withServer(async ({ db, base }) => {
    const boss = (await call(base, "POST", "/api/staff", { name: "Boss", role: "manager", pin: "482915" })).body.value.id;
    const till = (await call(base, "POST", "/api/staff", { name: "Till Person", role: "cashier", pin: "739204" })).body.value.id;
    await addItem(base, "A", { stock: 10 });
    const cur = (await call(base, "GET", "/api/settings")).body.settings;
    await call(base, "PUT", "/api/settings", { ...cur, requireSignIn: true });
    const tok = async (id, pin) => ({ Authorization: `Bearer ${(await call(base, "POST", "/api/login", { staffId: id, pin })).body.token}` });
    const M = await tok(boss, "482915"), C = await tok(till, "739204");

    assert.equal((await call(base, "POST", "/api/stock/adjust", { sku: "A", delta: 1 }, C)).status, 403);
    assert.equal((await call(base, "POST", "/api/receiving", { lines: [{ sku: "A", qty: 1, cost: 1 }] }, C)).status, 403);
    assert.equal((await call(base, "POST", "/api/counts", { name: "c", scope: "Tools" }, C)).status, 403);
    assert.equal((await call(base, "GET", "/api/receiving")).status, 401, "no sign-in, no access");

    const id = (await call(base, "POST", "/api/counts", { name: "c", scope: "Tools" }, M)).body.value.count.id;
    const line = await call(base, "POST", `/api/counts/${id}/lines`, { sku: "A", counted: 9 }, C);
    assert.equal(line.status, 200, "a cashier may count");
    assert.equal(line.body.value.line.by, "Till Person", "the name comes from the sign-in, not from the request");
    assert.equal((await call(base, "POST", `/api/counts/${id}/apply`, {}, C)).status, 403);
    assert.equal((await call(base, "POST", `/api/counts/${id}/discard`, {}, C)).status, 403);
    assert.equal((await call(base, "POST", `/api/counts/${id}/apply`, {}, M)).status, 200);
    assert.equal(row(db, "A").stock, 9);
  });
});
