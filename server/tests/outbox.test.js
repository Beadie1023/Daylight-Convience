const { test } = require("node:test");
const assert = require("node:assert/strict");
const { withServer } = require("./helpers");
const { createApi } = require("../../js/api");
const { createOutbox } = require("../../js/outbox");

function fakeStorage() {
  const data = {};
  return { getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => { data[k] = String(v); }, removeItem: (k) => { delete data[k]; } };
}

// A register: the real api client talking to the real test server, with a switch for pulling the network cable.
function register(base, code) {
  const net = { up: true };
  const fetchFn = (p, o) => (net.up ? fetch(base + p, o) : Promise.reject(new Error("network down")));
  const storage = fakeStorage();
  const api = createApi({ fetch: fetchFn, storage, search: "?useServer=1", context: () => ({ actor: "Ann", register: code }) });
  const outbox = createOutbox({ api, storage });
  return { net, api, outbox, storage, code };
}
const body = (ref, receiptNo, at, extra = {}) => ({
  items: [{ sku: "A", qty: 1, price: 10 }], tender: "Cash", tendered: 20, clientTotal: 11, clientRef: ref,
  offline: { receiptNo, at }, ...extra
});
async function addItem(api, sku, stock = 10) {
  await api.createProduct({ sku, name: `Item ${sku}`, stock, price: 10, cost: 4, barcode: "", category: "T" });
}

test("a register keeps a few spare receipt numbers and tops them up when they run low", async () => {
  await withServer(async ({ base }) => {
    const r = register(base, "R1");
    assert.equal(r.outbox.spare("R1"), 0);
    await r.outbox.topUp("R1");
    assert.equal(r.outbox.spare("R1"), 20);
    await r.outbox.topUp("R1");
    assert.equal(r.outbox.spare("R1"), 20, "no need to ask again yet");
    const first = r.outbox.take("R1");
    assert.equal(first, "R1-00001");
    for (let i = 0; i < 10; i++) r.outbox.take("R1");
    assert.equal(r.outbox.spare("R1"), 9);
    await r.outbox.topUp("R1");
    assert.equal(r.outbox.spare("R1"), 29);
    assert.equal(r.outbox.take("R9"), null, "another register's numbers are never handed out");
  });
});

test("selling with the network down, then reconnecting: every sale arrives once, in order, with its own number", async () => {
  await withServer(async ({ db, base }) => {
    const r = register(base, "R1");
    await addItem(r.api, "A", 10);
    await r.outbox.topUp("R1");

    r.net.up = false;
    await assert.rejects(r.api.createSale({ items: [{ sku: "A", qty: 1, price: 10 }], tender: "Cash", tendered: 20 }), (e) => e.status === 0);
    const made = [];
    for (let i = 0; i < 3; i++) {
      const no = r.outbox.take("R1");
      const at = new Date(Date.now() - (3 - i) * 1000).toISOString();
      assert.ok(r.outbox.add({ total: 11, body: body("ref-" + i, no, at) }));
      made.push(no);
    }
    assert.deepEqual(r.outbox.counts(), { waiting: 3, stuck: 0 });
    const down = await r.outbox.flush();
    assert.equal(down.offline, true);
    assert.deepEqual(r.outbox.counts(), { waiting: 3, stuck: 0 }, "still waiting, nothing lost");

    // the other register keeps selling normally in the meantime: no clash
    const r2 = register(base, "R2");
    const online = await r2.api.createSale({ items: [{ sku: "A", qty: 1, price: 10 }], tender: "Cash", tendered: 20 });
    assert.equal(online.receiptNo, "R2-00001");

    r.net.up = true;
    const done = await r.outbox.flush();
    assert.deepEqual(done.sent.map((s) => s.receiptNo), made);
    assert.deepEqual(r.outbox.counts(), { waiting: 0, stuck: 0 });
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sales WHERE offline = 1").get().c, 3);
    assert.equal(db.prepare("SELECT stock FROM products WHERE sku = 'A'").get().stock, 6);
    // a second flush has nothing to do, and a register that restarts mid-way finds the same queue
    assert.deepEqual((await r.outbox.flush()).sent, []);
  });
});

test("a flush that is cut off half way carries on later without doubling anything", async () => {
  await withServer(async ({ db, base }) => {
    const r = register(base, "R1");
    await addItem(r.api, "A", 10);
    await r.outbox.topUp("R1");
    const at = new Date(Date.now() - 5000).toISOString();
    for (let i = 0; i < 3; i++) r.outbox.add({ total: 11, body: body("ref-" + i, r.outbox.take("R1"), at) });
    // the network dies right after the first sale is saved
    let sentCount = 0;
    const realFetch = r.net;
    const api2 = createApi({ fetch: (p, o) => (sentCount++ >= 1 ? Promise.reject(new Error("down")) : fetch(base + p, o)), storage: fakeStorage(), search: "?useServer=1", context: () => ({ register: "R1" }) });
    // reuse the same stored queue and numbers
    const ob2 = createOutbox({ api: api2, storage: r.storage });
    const cut = await ob2.flush();
    assert.equal(cut.sent.length, 1);
    assert.equal(cut.offline, true);
    assert.equal(ob2.counts().waiting, 2);
    const rest = await r.outbox.flush();
    assert.equal(rest.sent.length, 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sales").get().c, 3);
    assert.equal(db.prepare("SELECT stock FROM products WHERE sku = 'A'").get().stock, 7);
    void realFetch;
  });
});

test("the reply was lost after the server saved the sale: sending again does not make a second sale", async () => {
  await withServer(async ({ db, base }) => {
    const r = register(base, "R1");
    await addItem(r.api, "A", 10);
    await r.outbox.topUp("R1");
    const no = r.outbox.take("R1");
    const b = body("ref-x", no, new Date(Date.now() - 1000).toISOString());
    await r.api.createSale(b); // saved, but pretend the till never heard back
    r.outbox.add({ total: 11, body: b });
    const done = await r.outbox.flush();
    assert.equal(done.sent.length, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sales").get().c, 1);
    assert.equal(db.prepare("SELECT stock FROM products WHERE sku = 'A'").get().stock, 9);
  });
});

test("if the first try had reached the server under a normal number, the till is told which receipt to keep", async () => {
  await withServer(async ({ db, base }) => {
    const r = register(base, "R1");
    await addItem(r.api, "A", 10);
    await r.outbox.topUp("R1");
    const plain = { items: [{ sku: "A", qty: 1, price: 10 }], tender: "Cash", tendered: 20, clientRef: "same-sale" };
    const saved = await r.api.createSale(plain); // saved as a normal sale, but the reply never arrived
    const no = r.outbox.take("R1");
    r.outbox.add({ total: 11, body: { ...plain, offline: { receiptNo: no, at: new Date(Date.now() - 1000).toISOString() } } });
    const done = await r.outbox.flush();
    assert.deepEqual(done.renumbered, [{ queued: no, saved: saved.receiptNo }]);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sales").get().c, 1, "still only one sale");
  });
});

test("a sale the server refuses is parked as stuck with the reason, and the others still go through", async () => {
  await withServer(async ({ db, base }) => {
    const r = register(base, "R1");
    await addItem(r.api, "A", 10);
    await r.outbox.topUp("R1");
    const at = new Date(Date.now() - 5000).toISOString();
    r.outbox.add({ total: 11, body: body("ref-bad", "R1-99999", at) }); // a number the server never gave
    r.outbox.add({ total: 11, body: body("ref-ok", r.outbox.take("R1"), at) });
    const done = await r.outbox.flush();
    assert.equal(done.sent.length, 1);
    assert.deepEqual(r.outbox.counts(), { waiting: 0, stuck: 1 });
    assert.match(r.outbox.stuck()[0].error, /not given to this register/);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sales").get().c, 1);
    // a stuck sale is not retried forever
    assert.deepEqual((await r.outbox.flush()).sent, []);
  });
});

test("when the browser cannot store the waiting sale, add() says so and the sale must not go ahead", () => {
  const full = { getItem: () => null, setItem: () => { throw new Error("quota"); } };
  const ob = createOutbox({ api: {}, storage: full });
  assert.equal(ob.add({ total: 1, body: { clientRef: "r", offline: { receiptNo: "R1-1" } } }), false);
});
