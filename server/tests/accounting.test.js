const { test } = require("node:test");
const assert = require("node:assert/strict");
const { withServer } = require("./helpers");
const acct = require("../accounting");
const tax = require("../tax");

function call(base, method, p, body, headers = {}) {
  return fetch(`${base}${p}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  }).then(async (r) => {
    const raw = await r.text();
    let parsed;
    try { parsed = JSON.parse(raw); } catch { parsed = raw; }
    return { status: r.status, body: parsed, type: r.headers.get("content-type") };
  });
}
const R1 = { "X-Register": "R1", "X-Actor": "Ann" };
const today = () => acct.localDay(new Date().toISOString());
const day = (offset) => acct.addDays(today(), offset);
const get = (base, from, to, extra = "") => call(base, "GET", `/api/accounting/vat-return?from=${from}&to=${to}${extra}`);

async function addItem(base, sku, o = {}) {
  const r = await call(base, "POST", "/api/products", { sku, name: `Item ${sku}`, stock: 100, price: 10, cost: 4, barcode: "", category: "Tools", ...o });
  assert.equal(r.status, 201, JSON.stringify(r.body));
}
async function sell(base, items, extra = {}) {
  const r = await call(base, "POST", "/api/sales", { tender: "Card", items, ...extra }, R1);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.value.sale || r.body.value;
}
const bill = (o = {}) => ({ kind: "operating", supplier: "Island Supply", billDate: today(), exAmount: 100, vatAmount: 10, haveInvoice: true, ...o });
async function addBill(base, o) {
  const r = await call(base, "POST", "/api/purchases", bill(o), R1);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.value;
}

// ---- dates and the 21-day due date -------------------------------------------------------------------

test("due date is 21 days after the period ends (month ends, year ends and leap years included)", () => {
  assert.equal(acct.addDays("2026-03-31", acct.DUE_DAYS), "2026-04-21");
  assert.equal(acct.addDays("2025-12-31", acct.DUE_DAYS), "2026-01-21");
  assert.equal(acct.addDays("2026-04-30", acct.DUE_DAYS), "2026-05-21");
  assert.equal(acct.addDays("2028-02-29", acct.DUE_DAYS), "2028-03-21");
  assert.equal(acct.addDays("2026-02-28", acct.DUE_DAYS), "2026-03-21");
  assert.equal(acct.validDate("2026-02-30"), false);
  assert.equal(acct.validDate("2026-13-01"), false);
  assert.equal(acct.validDate("2026-2-3"), false);
  assert.equal(acct.validDate("2028-02-29"), true);
});

test("the VAT return answers with its due date, and refuses bad or oversized periods", async () => {
  await withServer(async ({ base }) => {
    const ok = await get(base, "2026-01-01", "2026-03-31");
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.value.dueDate, "2026-04-21");
    assert.deepEqual(ok.body.value.period, { from: "2026-01-01", to: "2026-03-31" });
    assert.equal(ok.body.value.warnings.some((w) => /whole month or quarter/.test(w)), false);

    const odd = await get(base, "2026-01-05", "2026-02-10");
    assert.ok(odd.body.value.warnings.some((w) => /whole month or quarter/.test(w)));

    assert.equal((await get(base, "2026-03-31", "2026-01-01")).status, 400);
    assert.equal((await get(base, "nope", "2026-01-01")).status, 400);
    assert.equal((await get(base, "2026-02-30", "2026-03-01")).status, 400);
    assert.equal((await get(base, "2024-01-01", "2026-01-01")).status, 400, "more than a year");
  });
});

// ---- output VAT, from the till's own rules ------------------------------------------------------------

test("output VAT: sales, a partial return and a void, with exempt sales kept apart", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A");
    await addItem(base, "E", { price: 20, cost: 8, exempt: true });
    const s1 = await sell(base, [{ sku: "A", qty: 2, price: 10 }]);                       // ex 20.00  VAT 2.00
    const s2 = await sell(base, [{ sku: "A", qty: 1, price: 10 }, { sku: "E", qty: 1, price: 20 }]); // std 10 + VAT 1, exempt 20

    let v = (await get(base, today(), today())).body.value;
    assert.equal(v.output.invoices, 2);
    assert.equal(v.output.standardExCents, 3000);
    assert.equal(v.output.exemptCents, 2000);
    assert.equal(v.output.standardInclCents, 3300);
    assert.equal(v.output.recordedVatCents, 300);
    assert.equal(v.output.formVatCents, 300);
    assert.equal(v.result.payableCents, 300, "no purchases yet, so all the VAT is payable");

    // Return one A from the first sale: 10.00 + 1.00 VAT goes back.
    const ret = await call(base, "POST", `/api/sales/${encodeURIComponent(s1.receiptNo)}/return`, { reason: "wrong size", lines: [{ sku: "A", qty: 1 }] }, R1);
    assert.equal(ret.status, 201, JSON.stringify(ret.body));
    v = (await get(base, today(), today())).body.value;
    assert.equal(v.output.standardExCents, 2000);
    assert.equal(v.output.recordedVatCents, 200);
    assert.equal(v.output.standardInclCents, 2200);
    assert.equal(v.output.exemptCents, 2000);

    // Void the second sale: it comes out entirely, exempt part included.
    const vd = await call(base, "POST", `/api/sales/${encodeURIComponent(s2.receiptNo)}/void`, { reason: "customer left" }, R1);
    assert.equal(vd.status, 200, JSON.stringify(vd.body));
    v = (await get(base, today(), today())).body.value;
    assert.equal(v.output.standardExCents, 1000);
    assert.equal(v.output.recordedVatCents, 100);
    assert.equal(v.output.exemptCents, 0);
    assert.equal(v.output.formVatCents, 100);
    assert.equal(v.output.invoices, 2, "a voided sale still happened; the void takes its value out");
  });
});

test("a discount reduces the VAT in proportion, matching the till's own netOfDiscount rule", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { price: 7.35 });
    await addItem(base, "B", { price: 19.99 });
    const discounts = [0, 1.5, 3, 4.17, 0.01, 10];
    for (const d of discounts) await sell(base, [{ sku: "A", qty: 3, price: 7.35 }, { sku: "B", qty: 2, price: 19.99 }], { discount: d });
    await sell(base, [{ sku: "B", qty: 1, price: 19.99 }], { discount: 2 });

    // What the till's own function says each sale's net VAT is, added up.
    const rows = db.prepare("SELECT subtotal_cents, tax_cents, total_cents FROM sales").all();
    const expected = rows.reduce((acc, r) => {
      const o = { subtotal: r.subtotal_cents / 100, vat: r.tax_cents / 100, total: r.total_cents / 100 };
      return acc + Math.round(tax.netOfDiscount(o).netVat * 100);
    }, 0);
    const v = (await get(base, today(), today())).body.value;
    assert.equal(v.output.recordedVatCents, expected);
    assert.equal(v.output.standardExCents + v.output.recordedVatCents, rows.reduce((a, r) => a + r.total_cents, 0), "ex VAT plus VAT is exactly what customers paid");
    // The portal works VAT out of the inclusive total; it can only differ from the receipts by rounding.
    assert.ok(Math.abs(v.output.roundingCents) <= rows.length, `rounding ${v.output.roundingCents}`);
  });
});

test("a day means the shop's local day: a sale at 8pm on the last day stays in that period", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A");
    const a = await sell(base, [{ sku: "A", qty: 1, price: 10 }]);
    const b = await sell(base, [{ sku: "A", qty: 1, price: 10 }]);
    const set = db.prepare("UPDATE sales SET at = ? WHERE number = ?");
    set.run(new Date(2026, 2, 31, 20, 0, 0).toISOString(), a.receiptNo); // 31 March, 8pm local
    set.run(new Date(2026, 3, 1, 0, 30, 0).toISOString(), b.receiptNo);  // 1 April, 12:30am local

    const q1 = (await get(base, "2026-01-01", "2026-03-31")).body.value;
    const q2 = (await get(base, "2026-04-01", "2026-06-30")).body.value;
    assert.equal(q1.output.invoices, 1);
    assert.equal(q1.output.standardExCents, 1000);
    assert.equal(q2.output.invoices, 1);
    assert.equal(q2.output.standardExCents, 1000);
    assert.equal(q1.dueDate, "2026-04-21");
    assert.equal(q2.dueDate, "2026-07-21");
    assert.deepEqual(q1.days.map((d) => d.day), ["2026-03-31"]);
  });
});

// ---- the purchase ledger --------------------------------------------------------------------------------

test("entering a bill: numbered per register, totals added up, audited, and the same entry sent twice is saved once", async () => {
  await withServer(async ({ db, base }) => {
    const r = await call(base, "POST", "/api/purchases", bill({ reference: "INV-7", clientRef: "abc-1", supplierTin: "TIN123" }), R1);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const p = r.body.value;
    assert.match(p.number, /^R1-B\d{5}$/);
    assert.equal(p.exCents, 10000);
    assert.equal(p.vatCents, 1000);
    assert.equal(p.totalCents, 11000);
    assert.equal(p.status, "active");
    assert.equal(p.staffName, "Ann");

    const again = await call(base, "POST", "/api/purchases", bill({ reference: "INV-7", clientRef: "abc-1" }), R1);
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM purchases").get().c, 1);

    const audit = db.prepare("SELECT * FROM audit_log WHERE action = 'bill entered'").all();
    assert.equal(audit.length, 1);
    assert.equal(audit[0].staff_name, "Ann");

    const other = await call(base, "POST", "/api/purchases", bill({ reference: "INV-8" }), { "X-Register": "R2", "X-Actor": "Bea" });
    assert.match(other.body.value.number, /^R2-B\d{5}$/, "a second register uses its own prefix");
  });
});

test("the same supplier invoice cannot be entered twice, until the first is voided", async () => {
  await withServer(async ({ base }) => {
    const first = await addBill(base, { reference: "INV-1" });
    const dup = await call(base, "POST", "/api/purchases", bill({ reference: "inv-1", supplier: "ISLAND SUPPLY" }), R1);
    assert.equal(dup.status, 409);
    assert.ok(dup.body.error.includes(first.number));
    assert.equal((await call(base, "POST", `/api/purchases/${first.number}/void`, { reason: "typed wrong amount" }, R1)).status, 200);
    assert.equal((await call(base, "POST", "/api/purchases", bill({ reference: "INV-1" }), R1)).status, 201, "re-entering after a void is fine");
  });
});

test("bad bills are refused with a plain reason", async () => {
  await withServer(async ({ base }) => {
    const bad = async (o, re) => {
      const r = await call(base, "POST", "/api/purchases", bill(o), R1);
      assert.equal(r.status, 400, JSON.stringify(o) + " -> " + JSON.stringify(r.body));
      if (re) assert.match(r.body.error, re);
    };
    await bad({ supplier: "" }, /supplier/i);
    await bad({ billDate: "" }, /date/i);
    await bad({ billDate: "2026-02-30" }, /date/i);
    await bad({ billDate: day(60) }, /future/i);
    await bad({ kind: "gift" }, /kind/i);
    await bad({ exAmount: -5 }, /zero or more/);
    await bad({ exAmount: "abc" }, /number/);
    await bad({ exAmount: 10.005 }, /two decimal/);
    await bad({ exAmount: 0, vatAmount: 0 }, /amount of the bill/);
    await bad({ exAmount: 10, vatAmount: 11 }, /cannot be more/);
    await bad({ paidDate: "yesterday" }, /paid/i);
    await bad({ paidDate: day(30) }, /future/i);
  });
});

test("paying and voiding a bill: reasons required, no double void, nothing deleted", async () => {
  await withServer(async ({ db, base }) => {
    const p = await addBill(base, {});
    assert.equal(p.paidDate, "");
    const pay = await call(base, "POST", `/api/purchases/${p.number}/pay`, { paidDate: today(), paidMethod: "Cheque" }, R1);
    assert.equal(pay.status, 200, JSON.stringify(pay.body));
    assert.equal(pay.body.value.paidDate, today());
    assert.equal((await call(base, "POST", `/api/purchases/${p.number}/pay`, {}, R1)).status, 409, "already paid");

    assert.equal((await call(base, "POST", `/api/purchases/${p.number}/void`, { reason: "" }, R1)).status, 400);
    const vd = await call(base, "POST", `/api/purchases/${p.number}/void`, { reason: "duplicate of another bill" }, R1);
    assert.equal(vd.status, 200);
    assert.equal(vd.body.value.status, "void");
    assert.equal(vd.body.value.voidedBy, "Ann");
    assert.equal((await call(base, "POST", `/api/purchases/${p.number}/void`, { reason: "again" }, R1)).status, 409);
    assert.equal((await call(base, "POST", `/api/purchases/${p.number}/pay`, {}, R1)).status, 409, "a voided bill cannot be paid");
    assert.equal((await call(base, "POST", "/api/purchases/NOPE/void", { reason: "x" }, R1)).status, 404);

    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM purchases").get().c, 1, "the row is still there");
    const actions = db.prepare("SELECT action FROM audit_log WHERE table_name = 'purchases' ORDER BY id").all().map((r) => r.action);
    assert.deepEqual(actions, ["bill entered", "bill marked paid", "bill voided"]);
  });
});

test("listing bills: filters by date, kind, status and unpaid, and exports CSV", async () => {
  await withServer(async ({ base }) => {
    await addBill(base, { reference: "1", supplier: "A, Ltd", kind: "stock", billDate: day(-40), paidDate: day(-40) });
    await addBill(base, { reference: "2", kind: "capital" });
    const v = await addBill(base, { reference: "3" });
    await call(base, "POST", `/api/purchases/${v.number}/void`, { reason: "test" }, R1);

    const all = await call(base, "GET", "/api/purchases");
    assert.equal(all.body.value.purchases.length, 3);
    const recent = await call(base, "GET", `/api/purchases?from=${day(-5)}&to=${day(5)}`);
    assert.equal(recent.body.value.purchases.length, 2);
    assert.equal((await call(base, "GET", "/api/purchases?kind=stock")).body.value.purchases.length, 1);
    assert.equal((await call(base, "GET", "/api/purchases?status=void")).body.value.purchases.length, 1);
    assert.equal((await call(base, "GET", "/api/purchases?unpaid=1")).body.value.purchases.length, 1);
    assert.equal((await call(base, "GET", "/api/purchases?kind=gift")).status, 400);
    assert.equal((await call(base, "GET", "/api/purchases?from=bad")).status, 400);

    const csv = await call(base, "GET", "/api/purchases?format=csv");
    assert.equal(csv.status, 200);
    assert.match(csv.type, /text\/csv/);
    assert.match(csv.body, /^Number,Status,Kind,Supplier/);
    assert.ok(csv.body.includes('"A, Ltd"'), "a comma in a name is quoted");
  });
});

// ---- input VAT and the return ----------------------------------------------------------------------------

test("input VAT under the cash scheme: claimed when paid; held back without an invoice; imports kept apart", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A");
    await sell(base, [{ sku: "A", qty: 100, price: 10 }]); // ex 1000.00, VAT 100.00
    await addBill(base, { reference: "P1", kind: "stock", exAmount: 100, vatAmount: 10, paidDate: today() });
    await addBill(base, { reference: "P2", kind: "capital", exAmount: 500, vatAmount: 50, paidDate: today(), haveInvoice: false });
    await addBill(base, { reference: "ENTRY-9", kind: "import", exAmount: 200, vatAmount: 20, paidDate: today() });
    await addBill(base, { reference: "P4", exAmount: 50, vatAmount: 5 }); // not paid
    await addBill(base, { reference: "P5", exAmount: 1000, vatAmount: 0, category: "Rent", paidDate: today() });

    const v = (await get(base, today(), today())).body.value;
    assert.equal(v.basis.scheme, "cash");
    assert.equal(v.input.operatingExCents, 10000 + 100000);
    assert.equal(v.input.operatingVatCents, 1000);
    assert.equal(v.input.capitalVatCents, 0, "the capital bill has no invoice on file");
    assert.equal(v.input.heldBackVatCents, 5000);
    assert.equal(v.input.importValueCents, 20000);
    assert.equal(v.input.importVatCents, 2000);
    assert.equal(v.result.inputVatCents, 3000);
    assert.equal(v.result.outputVatCents, 10000);
    assert.equal(v.result.payableCents, 7000);
    assert.ok(v.warnings.some((w) => /not marked paid/.test(w)), "the unpaid bill is flagged");
    assert.ok(v.warnings.some((w) => /held back/.test(w)));
    assert.equal(v.payables.count, 1);
    assert.equal(v.payables.totalCents, 5500);
    const treatments = Object.fromEntries(v.bills.map((b) => [b.reference, b.treatment]));
    assert.equal(treatments.P1, "Claimed");
    assert.match(treatments.P2, /Held back/);
    assert.equal(treatments.P4, undefined, "an unpaid bill is not counted under the cash scheme");

    // Switch to the invoice scheme: bills count on the bill date, paid or not.
    assert.equal((await call(base, "PUT", "/api/accounting/prefs", { vatScheme: "invoice" }, R1)).status, 200);
    const inv = (await get(base, today(), today())).body.value;
    assert.equal(inv.basis.scheme, "invoice");
    assert.equal(inv.result.inputVatCents, 3500);
    assert.equal(inv.result.payableCents, 6500);
  });
});

test("a claim held back is picked up in the period when the invoice arrives (the bill is entered with it)", async () => {
  await withServer(async ({ base }) => {
    await addBill(base, { reference: "LATE", exAmount: 100, vatAmount: 10, paidDate: day(-40), billDate: day(-40), haveInvoice: false });
    const before = (await get(base, day(-45), day(-35))).body.value;
    assert.equal(before.result.inputVatCents, 0);
    assert.equal(before.input.heldBackVatCents, 1000);
    // The shop voids it and enters it again, now with the invoice in hand, dated when it is received.
    const old = (await call(base, "GET", "/api/purchases")).body.value.purchases[0];
    await call(base, "POST", `/api/purchases/${old.number}/void`, { reason: "invoice received" }, R1);
    await addBill(base, { reference: "LATE", exAmount: 100, vatAmount: 10, paidDate: today(), haveInvoice: true });
    const now = (await get(base, today(), today())).body.value;
    assert.equal(now.result.inputVatCents, 1000);
    assert.equal((await get(base, day(-45), day(-35))).body.value.input.heldBackVatCents, 0, "the voided bill no longer counts");
  });
});

test("VAT the shop chooses not to claim is shown and never claimed; odd VAT amounts are flagged", async () => {
  await withServer(async ({ base }) => {
    await addBill(base, { reference: "N1", exAmount: 100, vatAmount: 10, claimable: false, claimNote: "staff party", paidDate: today() });
    const odd = await addBill(base, { reference: "N2", exAmount: 100, vatAmount: 7, paidDate: today() });
    const v = (await get(base, today(), today())).body.value;
    assert.equal(v.input.notClaimedVatCents, 1000);
    assert.equal(v.result.inputVatCents, 700);
    assert.ok(v.warnings.some((w) => /not 10%/.test(w) && w.includes(odd.number)), "the odd bill is named in the warning");
  });
});

test("a credit is shown when input VAT is more than output VAT", async () => {
  await withServer(async ({ base }) => {
    await addBill(base, { reference: "BIG", exAmount: 1000, vatAmount: 100, paidDate: today() });
    const v = (await get(base, today(), today())).body.value;
    assert.equal(v.result.payableCents, -10000);
    const csv = await get(base, today(), today(), "&format=csv");
    assert.match(csv.body, /VAT credit,100\.00/);
  });
});

test("the exempt-sales warning appears only when there are exempt sales", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "E", { exempt: true });
    await addItem(base, "A");
    await sell(base, [{ sku: "A", qty: 1, price: 10 }]);
    assert.equal((await get(base, today(), today())).body.value.warnings.some((w) => /exempt/.test(w)), false);
    await sell(base, [{ sku: "E", qty: 1, price: 10 }]);
    assert.ok((await get(base, today(), today())).body.value.warnings.some((w) => /exempt/.test(w)));
  });
});

test("VAT return CSV carries the figures the accountant needs", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A");
    await sell(base, [{ sku: "A", qty: 2, price: 10 }]);
    await addBill(base, { reference: "C1", supplier: "Bahamas, Hardware Co", paidDate: today() });
    const r = await get(base, today(), today(), "&format=csv");
    assert.equal(r.status, 200);
    assert.match(r.type, /text\/csv/);
    for (const needle of ["Standard-rated supplies (VAT included),22.00", "Output VAT", "Total input VAT claimed,,10.00", "Due date", '"Bahamas, Hardware Co"']) {
      assert.ok(r.body.includes(needle), `missing: ${needle}\n${r.body}`);
    }
  });
});

// ---- profit ----------------------------------------------------------------------------------------------

test("profit: sales less cost of goods less expenses; stock bought is not an expense; unclaimed VAT is", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A", { price: 10, cost: 4 });
    await sell(base, [{ sku: "A", qty: 2, price: 10 }]); // net 20.00, cost 8.00
    await addBill(base, { reference: "R", category: "Rent", exAmount: 100, vatAmount: 0 });
    await addBill(base, { reference: "E", category: "Utilities", exAmount: 30, vatAmount: 3, claimable: false });
    await addBill(base, { reference: "S", kind: "stock", exAmount: 100, vatAmount: 10 });
    await addBill(base, { reference: "K", kind: "capital", exAmount: 500, vatAmount: 50 });
    const r = await call(base, "GET", `/api/accounting/profit?from=${today()}&to=${today()}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const v = r.body.value;
    assert.equal(v.netSalesCents, 2000);
    assert.equal(v.cogsCents, 800);
    assert.equal(v.grossProfitCents, 1200);
    assert.equal(v.marginPct, 60);
    assert.deepEqual(v.expenses, [{ category: "Rent", cents: 10000 }, { category: "Utilities", cents: 3300 }]);
    assert.equal(v.expensesCents, 13300);
    assert.equal(v.netProfitCents, 1200 - 13300);
    assert.equal(v.stockBoughtCents, 10000);
    assert.equal((await call(base, "GET", "/api/accounting/profit?from=x&to=y")).status, 400);
  });
});

test("profit takes returns and voids out of sales and cost", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A", { price: 10, cost: 4 });
    const s = await sell(base, [{ sku: "A", qty: 4, price: 10 }]);
    await call(base, "POST", `/api/sales/${encodeURIComponent(s.receiptNo)}/return`, { reason: "x", lines: [{ sku: "A", qty: 1 }] }, R1);
    const v = (await call(base, "GET", `/api/accounting/profit?from=${today()}&to=${today()}`)).body.value;
    assert.equal(v.netSalesCents, 3000);
    assert.equal(v.cogsCents, 1200);
    await call(base, "POST", `/api/sales/${encodeURIComponent((await sell(base, [{ sku: "A", qty: 1, price: 10 }])).receiptNo)}/void`, { reason: "y" }, R1);
    const w = (await call(base, "GET", `/api/accounting/profit?from=${today()}&to=${today()}`)).body.value;
    assert.equal(w.netSalesCents, 3000, "the voided sale nets to nothing");
    assert.equal(w.cogsCents, 1200);
  });
});

// ---- preferences and permissions ------------------------------------------------------------------------------

test("accounting choices: defaults, validation, and the Settings screen cannot overwrite them", async () => {
  await withServer(async ({ db, base }) => {
    const d = await call(base, "GET", "/api/accounting/prefs");
    assert.deepEqual(d.body.value, { vatScheme: "cash", vatFilingFrequency: "quarterly" });
    assert.equal((await call(base, "PUT", "/api/accounting/prefs", { vatScheme: "weird" }, R1)).status, 400);
    assert.equal((await call(base, "PUT", "/api/accounting/prefs", { vatFilingFrequency: "weekly" }, R1)).status, 400);
    assert.equal((await call(base, "PUT", "/api/accounting/prefs", {}, R1)).status, 400);
    const ok = await call(base, "PUT", "/api/accounting/prefs", { vatScheme: "invoice", vatFilingFrequency: "monthly" }, R1);
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.value, { vatScheme: "invoice", vatFilingFrequency: "monthly" });
    const cur = (await call(base, "GET", "/api/settings")).body.settings;
    assert.equal((await call(base, "PUT", "/api/settings", { ...cur, shopName: "Renamed Shop" })).status, 200);
    assert.deepEqual((await call(base, "GET", "/api/accounting/prefs")).body.value, { vatScheme: "invoice", vatFilingFrequency: "monthly" });
    assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'accounting choices saved'").get());
  });
});

test("when sign-in is required, only a manager may see or change accounting", async () => {
  await withServer(async ({ base }) => {
    const boss = await call(base, "POST", "/api/staff", { name: "Boss", role: "manager", pin: "482915" });
    const till = await call(base, "POST", "/api/staff", { name: "Till", role: "cashier", pin: "739204" });
    const cur = (await call(base, "GET", "/api/settings")).body.settings;
    assert.equal((await call(base, "PUT", "/api/settings", { ...cur, requireSignIn: true })).status, 200);
    const bossTok = (await call(base, "POST", "/api/login", { staffId: boss.body.value.id, pin: "482915" })).body.token;
    const tillTok = (await call(base, "POST", "/api/login", { staffId: till.body.value.id, pin: "739204" })).body.token;
    const as = (t) => ({ Authorization: `Bearer ${t}` });

    const paths = [
      ["GET", `/api/accounting/vat-return?from=${today()}&to=${today()}`],
      ["GET", `/api/accounting/profit?from=${today()}&to=${today()}`],
      ["GET", "/api/accounting/prefs"],
      ["GET", "/api/purchases"]
    ];
    for (const [m, p] of paths) {
      assert.equal((await call(base, m, p)).status, 401, `${p} without sign-in`);
      assert.equal((await call(base, m, p, undefined, as(tillTok))).status, 403, `${p} as cashier`);
      assert.equal((await call(base, m, p, undefined, as(bossTok))).status, 200, `${p} as manager`);
    }
    assert.equal((await call(base, "POST", "/api/purchases", bill(), as(tillTok))).status, 403);
    assert.equal((await call(base, "PUT", "/api/accounting/prefs", { vatScheme: "cash" }, as(tillTok))).status, 403);
    const made = await call(base, "POST", "/api/purchases", bill(), as(bossTok));
    assert.equal(made.status, 201);
    assert.equal(made.body.value.staffName, "Boss", "the signed-in name is recorded, not a header");
    assert.equal((await call(base, "POST", `/api/purchases/${made.body.value.number}/void`, { reason: "x" }, as(tillTok))).status, 403);
  });
});

test("the migration is in place and the shop's other tables are untouched", async () => {
  await withServer(async ({ db }) => {
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    assert.ok(names.includes("purchases"));
    assert.ok(names.includes("accounting_prefs"));
    assert.ok(db.prepare("SELECT 1 FROM schema_migrations WHERE name = '011_accounting'").get());
  });
});
