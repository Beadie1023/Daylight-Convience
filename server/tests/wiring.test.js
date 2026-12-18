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

async function addItem(base, sku, { stock = 10, price = 10, cost = 4, unit = "" } = {}) {
  const r = await call(base, "POST", "/api/products", { sku, name: `Item ${sku}`, stock, price, cost, unit, barcode: "", category: "T" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
}
const stockOf = (db, sku) => db.prepare("SELECT stock FROM products WHERE sku = ?").get(sku).stock;
const bills = (db) => db.prepare("SELECT * FROM purchases ORDER BY id").all();

test("receiving a delivery with a bill makes the supplier bill in the same step", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 5, cost: 4 });
    await addItem(base, "B", { stock: 0, cost: 0 });
    const r = await call(base, "POST", "/api/receiving", {
      supplier: "Hardware Wholesale Ltd", ref: "INV-77",
      lines: [{ sku: "A", qty: 10, cost: 5 }, { sku: "B", qty: 4, cost: 2.5 }],
      bill: { vatAmount: "6.00", otherCharges: "10.00" }
    }, R1);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    // 10 x 5.00 + 4 x 2.50 = 60.00 on the lines, plus 10.00 freight, before VAT
    const bill = r.body.value.bill;
    assert.equal(bill.kind, "stock");
    assert.equal(bill.supplier, "Hardware Wholesale Ltd");
    assert.equal(bill.reference, "INV-77");
    assert.equal(bill.exCents, 7000);
    assert.equal(bill.vatCents, 600);
    assert.equal(bill.totalCents, 7600);
    assert.equal(bill.deliveryId, r.body.value.receipt.id);
    assert.equal(r.body.value.receipt.bill, bill.number);
    assert.equal(stockOf(db, "A"), 15);
    assert.equal(stockOf(db, "B"), 4);
    assert.equal(bills(db).length, 1);
    // the bill shows in the purchase ledger, linked to the delivery
    const list = await call(base, "GET", "/api/purchases");
    assert.equal(list.body.value.purchases[0].deliveryId, r.body.value.receipt.id);
    // and the delivery list remembers its bill
    const rec = await call(base, "GET", "/api/receiving");
    assert.equal(rec.body.receipts.at(-1).bill, bill.number);
    assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'bill entered'").get());
  });
});

test("a delivery without the bill option behaves exactly as before", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 1 });
    const r = await call(base, "POST", "/api/receiving", { supplier: "X", ref: "1", lines: [{ sku: "A", qty: 3, cost: 4 }] }, R1);
    assert.equal(r.status, 201);
    assert.equal(r.body.value.bill, null);
    assert.equal(r.body.value.receipt.bill, "");
    assert.equal(bills(db).length, 0);
    assert.equal(stockOf(db, "A"), 4);
  });
});

test("if the bill cannot be saved, the delivery is refused and stock does not change", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { stock: 5 });
    const first = await call(base, "POST", "/api/receiving", { supplier: "Acme", ref: "INV-1", lines: [{ sku: "A", qty: 2, cost: 5 }], bill: { vatAmount: "1" } }, R1);
    assert.equal(first.status, 201);
    assert.equal(stockOf(db, "A"), 7);
    // the same supplier invoice again: refused, nothing received
    const dup = await call(base, "POST", "/api/receiving", { supplier: "ACME", ref: "inv-1", lines: [{ sku: "A", qty: 9, cost: 5 }], bill: {} }, R1);
    assert.equal(dup.status, 409);
    assert.match(dup.body.error, /already entered/);
    assert.match(dup.body.error, /Untick/);
    assert.equal(stockOf(db, "A"), 7, "stock must not change when the bill is refused");
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM receiving").get().c, 1);
    assert.equal(bills(db).length, 1);
    // no supplier: cannot make a bill
    const noSup = await call(base, "POST", "/api/receiving", { supplier: "", ref: "", lines: [{ sku: "A", qty: 1, cost: 5 }], bill: {} }, R1);
    assert.equal(noSup.status, 400);
    // no costs: nothing to bill
    const noCost = await call(base, "POST", "/api/receiving", { supplier: "Acme", ref: "INV-2", lines: [{ sku: "A", qty: 1, cost: 0 }], bill: {} }, R1);
    assert.equal(noCost.status, 400);
    assert.match(noCost.body.error, /unit cost/);
    assert.equal(stockOf(db, "A"), 7);
    // the same delivery sent twice (same clientRef) makes one delivery and one bill
    const body = { supplier: "Acme", ref: "INV-3", clientRef: "D-ONCE", lines: [{ sku: "A", qty: 1, cost: 5 }], bill: { vatAmount: "0.50" } };
    assert.equal((await call(base, "POST", "/api/receiving", body, R1)).status, 201);
    const again = await call(base, "POST", "/api/receiving", body, R1);
    assert.equal(again.status, 200);
    assert.equal(stockOf(db, "A"), 8);
    assert.equal(bills(db).length, 2);
  });
});

test("a delivery can be marked paid when the bill is made", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A", { stock: 0 });
    const r = await call(base, "POST", "/api/receiving", { supplier: "Acme", ref: "P-1", lines: [{ sku: "A", qty: 2, cost: 5 }],
      bill: { vatAmount: "1.00", paidDate: new Date().toLocaleDateString("en-CA"), paidMethod: "Cheque" } }, R1);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.value.bill.paidMethod, "Cheque");
    assert.ok(r.body.value.bill.paidDate);
    const owed = await call(base, "GET", "/api/accounting/payables");
    assert.equal(owed.body.value.totals.total, 0, "a paid bill is not owed");
  });
});

test("bills owed to suppliers are grouped by supplier and aged by bill date", async () => {
  await withServer(async ({ base }) => {
    const day = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return d.toLocaleDateString("en-CA"); };
    const bill = (supplier, reference, n, ex) => call(base, "POST", "/api/purchases", { kind: "stock", supplier, reference, billDate: day(n), exAmount: ex, vatAmount: "0" }, R1);
    assert.equal((await bill("Acme", "1", 5, "100")).status, 201);
    assert.equal((await bill("Acme", "2", 45, "200")).status, 201);
    assert.equal((await bill("Zed Co", "3", 100, "50")).status, 201);
    assert.equal((await bill("Zed Co", "4", 130, "25")).status, 201);
    const r = await call(base, "GET", "/api/accounting/payables");
    assert.equal(r.status, 200);
    const v = r.body.value;
    assert.equal(v.totals.total, 37500);
    assert.equal(v.totals.current, 10000);
    assert.equal(v.totals.d30, 20000);
    assert.equal(v.totals.d90, 5000);
    assert.equal(v.totals.over90, 2500);
    assert.equal(v.suppliers[0].supplier, "Acme");
    assert.equal(v.suppliers[0].total, 30000);
    assert.equal(v.suppliers[1].bills.length, 2);
    assert.equal((await call(base, "GET", "/api/accounting/payables?asAt=nope")).status, 400);
  });
});

test("VAT return filed: one record per period, voided with a reason, shown on the worksheet", async () => {
  await withServer(async ({ db, base }) => {
    const q = "from=2026-07-01&to=2026-09-30";
    const before = await call(base, "GET", `/api/accounting/vat-return?${q}`);
    assert.equal(before.body.value.filing, null);
    const rec = await call(base, "POST", "/api/accounting/filings", { from: "2026-07-01", to: "2026-09-30", filedOn: "2026-10-15", reference: "CONF-123", paidAmount: "250.00" }, R1);
    assert.equal(rec.status, 201, JSON.stringify(rec.body));
    assert.equal(rec.body.value.reference, "CONF-123");
    assert.equal(rec.body.value.paidCents, 25000);
    assert.equal(rec.body.value.netCents, 0, "it keeps the worksheet's figures from the day it was filed");
    const after = await call(base, "GET", `/api/accounting/vat-return?${q}`);
    assert.equal(after.body.value.filing.reference, "CONF-123");
    // a second record for the same period is refused
    assert.equal((await call(base, "POST", "/api/accounting/filings", { from: "2026-07-01", to: "2026-09-30", filedOn: "2026-10-16" }, R1)).status, 409);
    // void needs a reason, then it can be recorded again
    assert.equal((await call(base, "POST", `/api/accounting/filings/${rec.body.value.id}/void`, {}, R1)).status, 400);
    assert.equal((await call(base, "POST", `/api/accounting/filings/${rec.body.value.id}/void`, { reason: "Wrong period" }, R1)).status, 200);
    assert.equal((await call(base, "GET", `/api/accounting/vat-return?${q}`)).body.value.filing, null);
    assert.equal((await call(base, "POST", "/api/accounting/filings", { from: "2026-07-01", to: "2026-09-30", filedOn: "2026-10-17", reference: "CONF-456" }, R1)).status, 201);
    const list = await call(base, "GET", "/api/accounting/filings");
    assert.equal(list.body.value.filings.length, 2);
    assert.equal(list.body.value.filings.filter((f) => f.status === "active").length, 1);
    // nothing is ever deleted
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM vat_filings").get().c, 2);
    // bad input
    assert.equal((await call(base, "POST", "/api/accounting/filings", { from: "2026-07-01", to: "nope" }, R1)).status, 400);
    assert.equal((await call(base, "POST", "/api/accounting/filings", { from: "2026-10-01", to: "2026-12-31", filedOn: "2099-01-01" }, R1)).status, 400);
  });
});

test("importing the single-computer till's backup brings its supplier bills and filed VAT returns", async () => {
  const { openDatabase } = require("../db");
  const { importBackup } = require("../import");
  const { fakeHardwareBackup, tempDbPath } = require("./helpers");
  const db = openDatabase(tempDbPath());
  const data = fakeHardwareBackup();
  data.bills = [
    { id: "B1", date: "2026-08-03", supplier: "Acme Supply", ref: "A-100", cat: "Stock for resale", ex: 200, vat: 20, treat: "added", claim: true, paidOn: "2026-08-20", notes: "Pipes", by: "Boss" },
    { id: "B2", date: "2026-08-10", supplier: "BPL", ref: "", cat: "Electricity (BPL)", ex: 300, vat: 30, treat: "added", claim: false, paidOn: "", notes: "", by: "Boss" },
    { id: "B3", date: "2026-08-11", supplier: "Acme Supply", ref: "a-100", cat: "Stock for resale", ex: 10, vat: 0, treat: "none", claim: false, paidOn: "", notes: "", by: "Boss" },
    { id: "B4", date: "2026-09-01", supplier: "Truck Co", ref: "T-1", cat: "Equipment & vehicles (long-lasting)", ex: 5000, vat: 500, treat: "added", claim: true, paidOn: "", notes: "", by: "Boss" }
  ];
  data.vatFilings = [
    { id: "F1", from: "2026-04-01", to: "2026-06-30", out: 900.5, inp: 400.25, net: 500.25, filedOn: "2026-07-15", ref: "CONF-1", paid: 500.25, by: "Boss" },
    { id: "F2", from: "2026-04-01", to: "2026-06-30", out: 1, inp: 1, net: 0, filedOn: "2026-07-16", ref: "dup", paid: 0, by: "Boss" }
  ];
  const r = importBackup(db, data);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.counts.bills, 4);
  assert.equal(r.counts.vat_filings, 1, "a second filing for the same period is skipped");
  const rows = db.prepare("SELECT * FROM purchases ORDER BY id").all();
  assert.deepEqual(rows.map((p) => p.kind), ["stock", "operating", "stock", "capital"]);
  assert.equal(rows[0].total_cents, 22000);
  assert.equal(rows[0].paid_date, "2026-08-20");
  assert.equal(rows[0].have_invoice, 1);
  assert.equal(rows[1].have_invoice, 0, "VAT with no supplier invoice on file is held back, as before");
  assert.equal(rows[1].paid_date, null);
  assert.notEqual(rows[2].reference.toLowerCase(), "a-100", "a repeated supplier invoice number is kept, marked as a copy");
  const f = db.prepare("SELECT * FROM vat_filings").get();
  assert.equal(f.paid_cents, 50025);
  assert.equal(f.reference, "CONF-1");
  // a bad bill stops the whole import, nothing saved
  const db2 = openDatabase(tempDbPath());
  const bad = fakeHardwareBackup();
  bad.bills = [{ date: "2026-01-01", supplier: "X", ex: 1, vat: 0 }, { date: "nope", supplier: "Y", ex: 1, vat: 0 }];
  const r2 = importBackup(db2, bad);
  assert.equal(r2.ok, false);
  assert.equal(db2.prepare("SELECT COUNT(*) AS c FROM purchases").get().c, 0);
  assert.equal(db2.prepare("SELECT COUNT(*) AS c FROM products").get().c, 0);
});

test("the charge box puts the cursor in the cash amount, filled in and selected, and Enter takes the cash once", () => {
  const src = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "..", "app.js"), "utf8");
  const pay = src.slice(src.indexOf("function openPay()"), src.indexOf("function holdTicket()"));
  assert.match(pay, /id="cashIn"[^>]*value="\$\{money\(t\.total\)\}"/, "the cash box starts with the amount due");
  assert.match(pay, /cashIn\.focus\(\);\s*cashIn\.select\(\);/, "the cash box is focused and selected");
  assert.match(pay, /e\.key !== "Enter"/, "Enter is handled");
  assert.match(pay, /e\.repeat \|\| enterUsed/, "a repeated Enter cannot charge twice");
});
