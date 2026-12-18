const { test } = require("node:test");
const assert = require("node:assert/strict");
const { importBackup } = require("../import");
const { resolveRegister } = require("../db");
const { fakeHardwareBackup, withServer } = require("./helpers");

function call(base, method, path, body, headers = {}) {
  return fetch(`${base}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
}
const R1 = { "X-Register": "R1", "X-Actor": "Ann" };
const R2 = { "X-Register": "R2", "X-Actor": "Bea" };

const lines = [
  { sku: "1526", name: "2\" Dwv Sweep", price: 3.25, cost: 2.05, qty: 2, unit: "", exempt: false, customNote: "keep me" },
  { sku: "1530", name: "Washers", price: 0.55, qty: 10 }
];
const hold = (extra = {}) => ({ name: "Mr Smith", items: lines, discount: 1.5, customerId: "q5", bin: "1234567890", ...extra });

test("hold a sale: numbered per register, lines kept exactly, audited", async () => {
  await withServer(async ({ db, base }) => {
    const a = await call(base, "POST", "/api/holds", hold(), R1);
    assert.equal(a.status, 201);
    assert.equal(a.body.value.number, "R1-H00001");
    assert.deepEqual(a.body.value.items, lines, "the till's lines come back untouched");
    assert.equal(a.body.value.discount, 1.5);
    assert.equal(a.body.value.customerId, "q5");
    assert.equal(a.body.value.by, "Ann");
    assert.equal((await call(base, "POST", "/api/holds", hold({ name: "" }), R1)).body.value.number, "R1-H00002");
    assert.equal((await call(base, "GET", "/api/holds")).body.holds.length, 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'sale held'").get().c, 2);
  });
});

test("a held sale needs real lines", async () => {
  await withServer(async ({ db, base }) => {
    for (const bad of [{ items: [] }, { items: [{ sku: "", qty: 1, price: 1 }] }, { items: [{ sku: "A", qty: 0, price: 1 }] }, { items: [{ sku: "A", qty: 1, price: -2 }] }, { items: lines, discount: -1 }]) {
      assert.equal((await call(base, "POST", "/api/holds", { name: "x", ...bad }, R1)).status, 400, JSON.stringify(bad));
    }
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM holds").get().c, 0);
  });
});

test("a second register gets its own numbers and sees the first one's held sales", async () => {
  await withServer(async ({ db, base }) => {
    await call(base, "POST", "/api/holds", hold(), R1);
    const b = await call(base, "POST", "/api/holds", hold({ name: "Other" }), R2);
    assert.equal(b.body.value.number, "R2-H00001");
    assert.equal(b.body.value.register, "R2");
    const all = (await call(base, "GET", "/api/holds", undefined, R2)).body.holds;
    assert.deepEqual(all.map((h) => h.number), ["R1-H00001", "R2-H00001"]);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM registers").get().c, 2);
  });
});

test("odd register names are not turned into registers", async () => {
  await withServer(async ({ db, base }) => {
    const r = await call(base, "POST", "/api/holds", hold(), { "X-Register": "bad name; DROP TABLE" });
    assert.equal(r.body.value.number, "R1-H00001", "fell back to the first register");
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM registers").get().c, 1);
    for (let i = 0; i < 30; i++) resolveRegister(db, `REG${i}`);
    assert.ok(db.prepare("SELECT COUNT(*) AS c FROM registers").get().c <= 20, "at most 20 registers");
  });
});

test("recalling a held sale: only one register gets it, and it is never deleted", async () => {
  await withServer(async ({ db, base }) => {
    const h = (await call(base, "POST", "/api/holds", hold(), R1)).body.value;
    const [x, y] = await Promise.all([
      call(base, "POST", `/api/holds/${h.id}/recall`, {}, R1),
      call(base, "POST", `/api/holds/${h.id}/recall`, {}, R2)
    ]);
    assert.deepEqual([x.status, y.status].sort(), [200, 409]);
    const winner = x.status === 200 ? x : y;
    assert.deepEqual(winner.body.value.items, lines);
    assert.equal((await call(base, "GET", "/api/holds")).body.holds.length, 0);
    const row = db.prepare("SELECT status, recalled_by FROM holds WHERE id = ?").get(h.id);
    assert.equal(row.status, "recalled");
    assert.ok(row.recalled_by);
    assert.equal((await call(base, "POST", `/api/holds/${h.id}/recall`, {}, R1)).status, 409);
    assert.equal((await call(base, "POST", "/api/holds/99999/recall", {}, R1)).status, 404);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'held sale recalled'").get().c, 1);
  });
});

const quote = (extra = {}) => ({
  who: "Smith Builders", phone: "555-0100", bin: "", customerId: "q9", validUntil: "2026-12-01", notes: "Job 4",
  items: lines, subtotal: 8.16, vat: 0.82, discount: 0, total: 8.98, store: { storeName: "Demo Shop" }, ...extra
});

test("save a quote: cents in the database, numbered, listed in order", async () => {
  await withServer(async ({ db, base }) => {
    const a = await call(base, "POST", "/api/quotes", quote(), R1);
    assert.equal(a.status, 201);
    assert.equal(a.body.value.no, "R1-Q00001");
    assert.equal(a.body.value.total, 8.98);
    assert.equal(a.body.value.status, "open");
    assert.deepEqual(a.body.value.items, lines);
    assert.equal(a.body.value.store.storeName, "Demo Shop");
    const row = db.prepare("SELECT * FROM quotes").get();
    assert.equal(row.total_cents, 898);
    assert.equal(row.vat_cents, 82);
    await call(base, "POST", "/api/quotes", quote({ who: "Second" }), R2);
    const list = (await call(base, "GET", "/api/quotes")).body.quotes;
    assert.deepEqual(list.map((q) => q.no), ["R1-Q00001", "R2-Q00001"]);
    assert.equal((await call(base, "POST", "/api/quotes", quote({ items: [] }), R1)).status, 400);
    assert.equal((await call(base, "POST", "/api/quotes", quote({ total: -1 }), R1)).status, 400);
    assert.equal((await call(base, "POST", "/api/quotes", quote({ validUntil: "" }), R1)).status, 400);
  });
});

test("a quote can be sold only once, even from two registers at the same moment", async () => {
  await withServer(async ({ db, base }) => {
    const q = (await call(base, "POST", "/api/quotes", quote(), R1)).body.value;
    const [x, y] = await Promise.all([
      call(base, "POST", `/api/quotes/${q.no}/convert`, { receiptNo: "R1-00007" }, R1),
      call(base, "POST", `/api/quotes/${q.no}/convert`, { receiptNo: "R2-00003" }, R2)
    ]);
    assert.deepEqual([x.status, y.status].sort(), [200, 409]);
    const win = x.status === 200 ? x : y;
    assert.equal(win.body.value.status, "converted");
    assert.ok(win.body.value.receiptNo);
    assert.equal((await call(base, "POST", `/api/quotes/${q.no}/decline`, {}, R1)).status, 409);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'quote sold'").get().c, 1);
    assert.equal((await call(base, "POST", "/api/quotes/NOPE/convert", { receiptNo: "x" }, R1)).status, 404);
    assert.equal((await call(base, "POST", `/api/quotes/${q.no}/convert`, {}, R1)).status, 400, "a receipt number is required");
  });
});

test("declining and removing a quote: it stays in the database", async () => {
  await withServer(async ({ db, base }) => {
    const q1 = (await call(base, "POST", "/api/quotes", quote(), R1)).body.value;
    const q2 = (await call(base, "POST", "/api/quotes", quote(), R1)).body.value;
    assert.equal((await call(base, "POST", `/api/quotes/${q1.no}/decline`, {}, R1)).body.value.status, "declined");
    assert.equal((await call(base, "POST", `/api/quotes/${q1.no}/convert`, { receiptNo: "R1-1" }, R1)).status, 409, "a declined quote cannot be sold");
    assert.equal((await call(base, "POST", `/api/quotes/${q2.no}/remove`, {}, R1)).status, 200);
    const list = (await call(base, "GET", "/api/quotes")).body.quotes;
    assert.deepEqual(list.map((q) => q.no), [q1.no]);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM quotes").get().c, 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'quote removed'").get().c, 1);
  });
});

test("with sign-in required: held sales and quotes need a token; cashiers cannot remove quotes", async () => {
  await withServer(async ({ db, base }) => {
    const boss = await call(base, "POST", "/api/staff", { name: "Boss", role: "manager", pin: "482915" });
    const till = await call(base, "POST", "/api/staff", { name: "Till", role: "cashier", pin: "739204" });
    const cur = (await call(base, "GET", "/api/settings")).body.settings;
    await call(base, "PUT", "/api/settings", { ...cur, requireSignIn: true });
    for (const [m, p, b] of [["GET", "/api/holds"], ["POST", "/api/holds", hold()], ["POST", "/api/holds/1/recall", {}], ["GET", "/api/quotes"], ["POST", "/api/quotes", quote()], ["POST", "/api/quotes/X/decline", {}]]) {
      assert.equal((await call(base, m, p, b)).status, 401, `${m} ${p}`);
    }
    const tok = (await call(base, "POST", "/api/login", { staffId: till.body.value.id, pin: "739204" })).body.token;
    const auth = { Authorization: `Bearer ${tok}`, "X-Register": "R1", "X-Actor": "Forged" };
    assert.equal((await call(base, "POST", "/api/holds", hold(), auth)).body.value.by, "Till", "name comes from the sign-in");
    const q = (await call(base, "POST", "/api/quotes", quote(), auth)).body.value;
    assert.equal((await call(base, "POST", `/api/quotes/${q.no}/remove`, {}, auth)).status, 403);
    const btok = (await call(base, "POST", "/api/login", { staffId: boss.body.value.id, pin: "482915" })).body.token;
    assert.equal((await call(base, "POST", `/api/quotes/${q.no}/remove`, {}, { Authorization: `Bearer ${btok}` })).status, 200);
  });
});

test("old held sales and quotes in a backup come across", async () => {
  await withServer(async ({ db, base }) => {
    const backup = fakeHardwareBackup();
    backup.holds = [{ id: 1700000000000, name: "Old hold", items: lines, discount: 0, customerId: "c1", bin: "" }];
    backup.quotes = [
      { no: "Q-12", at: "2026-10-01T10:00:00.000Z", by: "Manager", who: "Old Co", phone: "", bin: "", customerId: "c1", validUntil: "2026-10-15", notes: "", items: lines, subtotal: 10, vat: 1, discount: 0, total: 11, status: "converted", receiptNo: "FA-01005" },
      { no: "Q-13", validUntil: "2026-10-20", items: lines, subtotal: 5, vat: 0.5, discount: 0, total: 5.5, status: "open" }
    ];
    const r = importBackup(db, backup);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.counts.holds, 1);
    assert.equal(r.counts.quotes, 2);
    const holds = (await call(base, "GET", "/api/holds")).body.holds;
    assert.equal(holds[0].name, "Old hold");
    assert.deepEqual(holds[0].items, lines);
    const quotes = (await call(base, "GET", "/api/quotes")).body.quotes;
    assert.equal(quotes.find((q) => q.no === "Q-12").receiptNo, "FA-01005");
    assert.equal(quotes.find((q) => q.no === "Q-12").total, 11);
    // numbering carries on safely for new ones
    assert.equal((await call(base, "POST", "/api/quotes", quote(), R1)).body.value.no, "R1-Q00001");
  });
});
