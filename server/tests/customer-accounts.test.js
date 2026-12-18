const { test } = require("node:test");
const assert = require("node:assert/strict");
const { withServer } = require("./helpers");
const accounts = require("../accounts");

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
const stockOf = (db, sku) => db.prepare("SELECT stock FROM products WHERE sku = ?").get(sku).stock;

async function addItem(base, sku, { stock = 100, price = 10, cost = 4 } = {}) {
  const r = await call(base, "POST", "/api/products", { sku, name: `Item ${sku}`, stock, price, cost, unit: "", barcode: "", category: "T" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
}
async function addCustomer(base, name = "Joe Plumbing") {
  const r = await call(base, "POST", "/api/customers", { name, phone: "555-1234" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.value;
}
async function openAccount(base, cust, terms = { enabled: true, limit: 100, termsDays: 30 }) {
  const r = await call(base, "PUT", `/api/accounts/${cust.id}/terms`, { terms, version: cust.version }, R1);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.value;
}
// One item at 10.00 + 10% VAT = 11.00
const sellOnAccount = (base, cust, qty = 1, headers = R1, extra = {}) =>
  call(base, "POST", "/api/sales", { tender: "Account", customerId: cust.id, items: [line("A", qty, 10)], ...extra }, headers);
const account = async (base, cust) => (await call(base, "GET", `/api/accounts/${cust.id}`)).body.value;
const pay = (base, cust, amount, method = "Cash", extra = {}, headers = R1) =>
  call(base, "POST", `/api/accounts/${cust.id}/payments`, { amount, method, ...extra }, headers);
const today = () => new Date().toLocaleDateString("en-CA");

test("a sale on account goes on the ledger in the same step, and the till shows the balance", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A");
    const cust = await addCustomer(base);
    await openAccount(base, cust);
    const r = await sellOnAccount(base, cust, 2);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(r.body.value.payments, [{ method: "Account", amount: 22 }]);
    assert.equal(r.body.value.account.customer, cust.id);
    assert.equal(stockOf(db, "A"), 98);
    const acct = await account(base, cust);
    assert.equal(acct.balanceCents, 2200);
    assert.equal(acct.availableCents, 7800);
    assert.equal(acct.entries[0].kind, "charge");
    assert.equal(acct.entries[0].sale, r.body.value.receiptNo);
    // the customer list carries the balance
    const list = (await call(base, "GET", "/api/customers")).body.customers.find((c) => c.id === cust.id);
    assert.equal(list.account.balance, 22);
    assert.equal(list.account.limit, 100);
    assert.equal(list.account.enabled, true);
  });
});

test("an account sale is refused over the limit, for walk-in, and without an account; nothing is saved", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A");
    const cust = await addCustomer(base);
    const noAcct = await sellOnAccount(base, cust);
    assert.equal(noAcct.status, 409);
    assert.match(noAcct.body.error, /does not have a charge account/);
    const walkin = await call(base, "POST", "/api/sales", { tender: "Account", customerId: "c1", items: [line("A", 1, 10)] }, R1);
    assert.equal(walkin.status, 400);
    await openAccount(base, cust, { enabled: true, limit: 30, termsDays: 30 });
    assert.equal((await sellOnAccount(base, cust, 2)).status, 201); // 22.00
    const over = await sellOnAccount(base, cust, 1);               // 11.00 more = 33.00 > 30.00
    assert.equal(over.status, 409);
    assert.match(over.body.error, /Over the credit limit/);
    assert.equal(stockOf(db, "A"), 98, "a refused sale takes no stock");
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sales").get().c, 1);
    assert.equal((await account(base, cust)).balanceCents, 2200);
    // an offline account sale is never accepted
    const off = await sellOnAccount(base, cust, 1, R1, { offline: { at: new Date().toISOString(), receiptNo: "R1-00099" } });
    assert.equal(off.status, 400);
  });
});

test("two registers charging the same account cannot both pass the limit", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A");
    const cust = await addCustomer(base);
    await openAccount(base, cust, { enabled: true, limit: 15, termsDays: 30 });
    const results = await Promise.all([sellOnAccount(base, cust, 1, R1), sellOnAccount(base, cust, 1, R2)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
    assert.equal((await account(base, cust)).balanceCents, 1100);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sales").get().c, 1);
  });
});

test("payments: reduce the balance, need a reference for cheque and transfer, overpaying needs a yes, and a repeat is applied once", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A");
    const cust = await addCustomer(base);
    await openAccount(base, cust);
    await sellOnAccount(base, cust, 2); // owes 22.00
    const cash = await pay(base, cust, 10);
    assert.equal(cash.status, 201, JSON.stringify(cash.body));
    assert.equal(cash.body.value.account.balanceCents, 1200);
    assert.equal((await pay(base, cust, 5, "Cheque")).status, 400);
    assert.equal((await pay(base, cust, 5, "Cheque", { reference: "CHQ 1042" })).status, 201);
    assert.equal((await pay(base, cust, 5, "Bitcoin")).status, 400);
    assert.equal((await pay(base, cust, 0)).status, 400);
    assert.equal((await pay(base, cust, 1.234)).status, 400);
    // owes 7.00 now; paying 20 needs a yes to keep 13.00 as credit
    const over = await pay(base, cust, 20);
    assert.equal(over.status, 409);
    assert.equal(over.body.needsCreditOk, true);
    const ok = await pay(base, cust, 20, "Transfer", { reference: "TT-9", allowCredit: true });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.value.account.balanceCents, -1300);
    assert.equal(ok.body.value.account.creditCents, 1300);
    // same payment sent twice (same clientRef) is applied once
    const a = await pay(base, cust, 1, "Cash", { clientRef: "PAY-ONCE", allowCredit: true });
    const b = await pay(base, cust, 1, "Cash", { clientRef: "PAY-ONCE", allowCredit: true });
    assert.equal(a.status, 201);
    assert.equal(b.status, 200);
    assert.equal((await account(base, cust)).balanceCents, -1400);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM account_entries WHERE kind = 'payment'").get().c, 4);
  });
});

test("store credit is used first on the next account sale, and a customer without an account can spend only what they hold", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A");
    const cust = await addCustomer(base);
    // no account; a card sale is returned to store credit
    const sale = await call(base, "POST", "/api/sales", { tender: "Card", customerId: cust.id, items: [line("A", 2, 10)] }, R1);
    assert.equal(sale.status, 201);
    const ret = await call(base, "POST", `/api/sales/${sale.body.value.receiptNo}/return`, { lines: [{ sku: "A", qty: 1 }], reason: "Wrong size", refundTo: "credit" }, R1);
    assert.equal(ret.status, 201, JSON.stringify(ret.body));
    assert.deepEqual(ret.body.value.return.pay, [{ method: "Account", amount: 11 }]);
    assert.equal(ret.body.value.return.refund, 11);
    let acct = await account(base, cust);
    assert.equal(acct.creditCents, 1100);
    assert.equal(acct.entries[0].kind, "credit");
    // spends exactly the credit: fine. One cent more: refused.
    assert.equal((await sellOnAccount(base, cust, 1)).status, 201);
    assert.equal((await account(base, cust)).balanceCents, 0);
    assert.equal((await sellOnAccount(base, cust, 1)).status, 409);
    // store credit needs a named customer on the sale
    const walk = await call(base, "POST", "/api/sales", { tender: "Card", customerId: "c1", items: [line("A", 1, 10)] }, R1);
    const bad = await call(base, "POST", `/api/sales/${walk.body.value.receiptNo}/return`, { lines: [{ sku: "A", qty: 1 }], reason: "x", refundTo: "credit" }, R1);
    assert.equal(bad.status, 400);
    assert.equal(stockOf(db, "A"), 97, "100, less 2 sold, plus 1 returned, less 1 on account, less 1 walk-in; the refused credit return put nothing back");
  });
});

test("returns and voids of account sales take the money off the account; closing an owing account is refused", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A");
    const cust = await addCustomer(base);
    await openAccount(base, cust);
    const s1 = await sellOnAccount(base, cust, 3); // 33.00
    const s2 = await sellOnAccount(base, cust, 1); // 11.00
    assert.equal((await account(base, cust)).balanceCents, 4400);
    const ret = await call(base, "POST", `/api/sales/${s1.body.value.receiptNo}/return`, { lines: [{ sku: "A", qty: 1 }], reason: "Too many" }, R1);
    assert.equal(ret.status, 201);
    assert.deepEqual(ret.body.value.return.pay, [{ method: "Account", amount: 11 }]);
    assert.equal((await account(base, cust)).balanceCents, 3300);
    const vd = await call(base, "POST", `/api/sales/${s2.body.value.receiptNo}/void`, { reason: "Entered twice" }, R1);
    assert.equal(vd.status, 200, JSON.stringify(vd.body));
    const acct = await account(base, cust);
    assert.equal(acct.balanceCents, 2200);
    assert.deepEqual(acct.entries.slice(0, 2).map((e) => e.kind), ["void", "return"]);
    const c = (await call(base, "GET", "/api/customers")).body.customers.find((x) => x.id === cust.id);
    const close = await call(base, "PUT", `/api/accounts/${cust.id}/terms`, { terms: { enabled: false }, version: c.version }, R1);
    assert.equal(close.status, 409);
    assert.match(close.body.error, /still owes/);
  });
});

test("ageing applies payments to the oldest charges first and ages by due date", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A");
    const cust = await addCustomer(base);
    await openAccount(base, cust, { enabled: true, limit: 500, termsDays: 30 });
    for (let i = 0; i < 3; i++) assert.equal((await sellOnAccount(base, cust)).status, 201);
    assert.equal((await pay(base, cust, 15)).status, 201);
    const ago = (n) => new Date(Date.now() - n * 86400000).toISOString();
    const rows = db.prepare("SELECT id FROM account_entries WHERE kind = 'charge' ORDER BY id").all();
    db.prepare("UPDATE account_entries SET created_at = ? WHERE id = ?").run(ago(100), rows[0].id); // due 70 days ago
    db.prepare("UPDATE account_entries SET created_at = ? WHERE id = ?").run(ago(50), rows[1].id);  // due 20 days ago
    // the third charge and the payment stay today
    const r = await call(base, "GET", "/api/accounts/aging");
    assert.equal(r.status, 200);
    const row = r.body.value.customers[0];
    assert.equal(row.name, "Joe Plumbing");
    assert.equal(row.balanceCents, 1800);
    assert.equal(row.d90, 0);
    assert.equal(row.d30, 700, "the second charge has 7.00 left after the payment, 20 days overdue");
    assert.equal(row.current, 1100, "the newest charge is not due yet");
    assert.equal(row.overdueCents, 700);
    assert.equal(row.oldestOverdueDays, 20);
    assert.equal(r.body.value.totals.balanceCents, 1800);
    // looked at 60 days from now the same money is older
    const later = new Date(Date.now() + 60 * 86400000).toLocaleDateString("en-CA");
    const l = (await call(base, "GET", `/api/accounts/aging?asAt=${later}`)).body.value.customers[0];
    assert.equal(l.current, 0);
    assert.equal(l.d30 + l.d60 + l.d90 + l.over90, 1800);
    // the customer's own account lists the open invoices
    const acct = await account(base, cust);
    assert.equal(acct.invoices.length, 2);
    assert.equal(acct.overdueCents, 700);
  });
});

test("statement: opening balance, running balance and closing balance for a period", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A");
    const cust = await addCustomer(base);
    await openAccount(base, cust);
    await sellOnAccount(base, cust, 1); // 11.00
    await sellOnAccount(base, cust, 2); // 22.00
    await pay(base, cust, 5);
    const ago = (n) => new Date(Date.now() - n * 86400000).toISOString();
    const ids = db.prepare("SELECT id FROM account_entries ORDER BY id").all().map((r) => r.id);
    db.prepare("UPDATE account_entries SET created_at = ? WHERE id = ?").run(ago(40), ids[0]);
    const from = new Date(Date.now() - 10 * 86400000).toLocaleDateString("en-CA");
    const r = await call(base, "GET", `/api/accounts/${cust.id}/statement?from=${from}&to=${today()}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const st = r.body.value;
    assert.equal(st.openingCents, 1100);
    assert.deepEqual(st.lines.map((l) => l.runningCents), [3300, 2800]);
    assert.equal(st.closingCents, 2800);
    assert.equal(st.customer.name, "Joe Plumbing");
    assert.equal(st.termsDays, 30);
    assert.equal((await call(base, "GET", `/api/accounts/${cust.id}/statement?from=${today()}&to=2020-01-01`)).status, 400);
    assert.equal((await call(base, "GET", "/api/accounts/nobody/statement")).status, 404);
  });
});

test("history: lifetime spend after returns and voids, visits, favourites", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A");
    await addItem(base, "B", { price: 20 });
    const cust = await addCustomer(base);
    const s1 = await call(base, "POST", "/api/sales", { tender: "Card", customerId: cust.id, items: [line("A", 2, 10), line("B", 1, 20)] }, R1); // 22 + 22 = 44
    const s2 = await call(base, "POST", "/api/sales", { tender: "Card", customerId: cust.id, items: [line("A", 1, 10)] }, R1); // 11
    const s3 = await call(base, "POST", "/api/sales", { tender: "Card", customerId: cust.id, items: [line("B", 1, 20)] }, R1); // 22
    await call(base, "POST", "/api/sales", { tender: "Card", customerId: "c1", items: [line("A", 1, 10)] }, R1);
    await call(base, "POST", `/api/sales/${s1.body.value.receiptNo}/return`, { lines: [{ sku: "B", qty: 1 }], reason: "x" }, R1); // -22
    await call(base, "POST", `/api/sales/${s3.body.value.receiptNo}/void`, { reason: "y" }, R1);
    const h = (await call(base, "GET", `/api/accounts/${cust.id}/history`)).body.value;
    assert.equal(h.lifetimeSpendCents, 4400 + 1100 - 2200);
    assert.equal(h.saleCount, 2, "a voided sale is not a visit");
    assert.equal(h.sales.length, 3);
    assert.equal(h.sales.find((s) => s.receiptNo === s3.body.value.receiptNo).voided, true);
    assert.equal(h.sales.find((s) => s.receiptNo === s1.body.value.receiptNo).returnedCents, 2200);
    assert.equal(h.topItems[0].sku, "A");
    assert.ok(h.lastVisit);
    assert.equal(s2.status, 201);
  });
});

test("payout of store credit and manager adjustments: limits, reasons, audit", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A");
    const cust = await addCustomer(base);
    await openAccount(base, cust);
    await sellOnAccount(base, cust, 1); // owes 11
    assert.equal((await call(base, "POST", `/api/accounts/${cust.id}/payout`, { amount: 5, method: "Cash" }, R1)).status, 409, "nothing to pay out while they owe");
    const wo = await call(base, "POST", `/api/accounts/${cust.id}/adjust`, { amount: -11, note: "Written off: business closed" }, R1);
    assert.equal(wo.status, 201);
    assert.equal(wo.body.value.account.balanceCents, 0);
    assert.equal((await call(base, "POST", `/api/accounts/${cust.id}/adjust`, { amount: 0, note: "x" }, R1)).status, 400);
    await pay(base, cust, 20, "Cash", { allowCredit: true });
    assert.equal((await call(base, "POST", `/api/accounts/${cust.id}/payout`, { amount: 30, method: "Cash" }, R1)).status, 409);
    const out = await call(base, "POST", `/api/accounts/${cust.id}/payout`, { amount: 8, method: "Cash" }, R1);
    assert.equal(out.status, 201, JSON.stringify(out.body));
    assert.equal(out.body.value.account.creditCents, 1200);
    for (const a of ["account adjusted", "store credit paid out", "account payment"]) assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = ?").get(a), a);
    // nothing is ever deleted or edited: five rows, in order
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM account_entries").get().c, 4);
  });
});

test("money moves: cash payments count in the drawer and the day report; account sales do not", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A");
    const cust = await addCustomer(base);
    await openAccount(base, cust);
    const shift = await call(base, "POST", "/api/shifts/open", { float: 100 }, R1);
    assert.equal(shift.status, 201, JSON.stringify(shift.body));
    const id = shift.body.value.shift.id;
    await sellOnAccount(base, cust, 2); // 22.00 on account: no cash
    await pay(base, cust, 10, "Cash");
    await pay(base, cust, 4, "Cheque", { reference: "C-1" });
    await call(base, "POST", "/api/sales", { tender: "Cash", tendered: 20, items: [line("A", 1, 10)] }, R1); // +11.00 cash
    let sh = (await call(base, "GET", "/api/shifts")).body.shifts.find((s) => s.id === id);
    assert.equal(sh.expected, 121, "float 100 + 11 cash sale + 10 cash payment; the cheque and the account sale are not cash");
    const rep = (await call(base, "GET", `/api/reports/daily?date=${today()}`)).body.value;
    assert.equal(rep.byMethodCents.Cash, 2100);
    assert.equal(rep.byMethodCents.Cheque, 400);
    assert.equal(rep.byMethodCents.Account, 2200);
    assert.equal(rep.accountPaymentsCents, 1400);
    assert.equal(rep.accountPaymentsCount, 2);
    // store credit paid back in cash comes out of the drawer
    await pay(base, cust, 20, "Cash", { allowCredit: true });
    await call(base, "POST", `/api/accounts/${cust.id}/payout`, { amount: 6, method: "Cash" }, R1);
    sh = (await call(base, "GET", "/api/shifts")).body.shifts.find((s) => s.id === id);
    assert.equal(sh.expected, 121 + 20 - 6);
    const moves = (await call(base, "GET", `/api/accounts/moves?from=${today()}&to=${today()}`)).body.value.moves;
    assert.equal(moves.length, 4);
    assert.equal(moves[0].customer, "Joe Plumbing");
  });
});

test("cheque and transfer sales: need a reference, are not cash, and keep it on the receipt", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A");
    const noRef = await call(base, "POST", "/api/sales", { tender: "Cheque", items: [line("A", 1, 10)] }, R1);
    assert.equal(noRef.status, 400);
    assert.match(noRef.body.error, /cheque number/);
    const ch = await call(base, "POST", "/api/sales", { tender: "Cheque", reference: "1042", items: [line("A", 1, 10)] }, R1);
    assert.equal(ch.status, 201, JSON.stringify(ch.body));
    assert.deepEqual(ch.body.value.payments, [{ method: "Cheque", amount: 11, reference: "1042" }]);
    const tt = await call(base, "POST", "/api/sales", { tender: "Transfer", reference: "TT-77", items: [line("A", 1, 10)] }, R1);
    assert.equal(tt.status, 201);
    // returns go back the way the sale was paid
    const ret = await call(base, "POST", `/api/sales/${ch.body.value.receiptNo}/return`, { lines: [{ sku: "A", qty: 1 }], reason: "x" }, R1);
    assert.deepEqual(ret.body.value.return.pay, [{ method: "Cheque", amount: 11 }]);
    assert.equal((await call(base, "POST", "/api/sales", { tender: "Cheque", reference: "1", items: [line("A", 1, 10)], offline: { at: new Date().toISOString(), receiptNo: "R1-00050" } }, R1)).status, 400);
  });
});

test("price levels: saved on their own, survive a Settings save, and a level price is not flagged as a price change", async () => {
  await withServer(async ({ db, base }) => {
    await addItem(base, "A", { price: 10, cost: 4 });
    await addItem(base, "T", { price: 10, cost: 9.5 }); // thin margin
    const cust = await addCustomer(base);
    assert.equal((await call(base, "PUT", "/api/price-levels", { levels: [{ name: "", discountPct: 5 }] }, R1)).status, 400);
    assert.equal((await call(base, "PUT", "/api/price-levels", { levels: [{ name: "Contractor", discountPct: 150 }] }, R1)).status, 400);
    assert.equal((await call(base, "PUT", "/api/price-levels", { levels: [{ name: "A", discountPct: 1 }, { name: "a", discountPct: 2 }] }, R1)).status, 400);
    const saved = await call(base, "PUT", "/api/price-levels", { levels: [{ name: "Contractor", discountPct: 15 }, { name: "Wholesale", discountPct: 25, floorAtCost: false }] }, R1);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    // saving the Settings screen must not wipe them
    const cur = (await call(base, "GET", "/api/settings")).body.settings;
    assert.equal((await call(base, "PUT", "/api/settings", { ...cur, shopName: "Renamed" })).status, 200);
    assert.equal((await call(base, "GET", "/api/price-levels")).body.levels.length, 2);
    // put the customer on a level (it must exist)
    const bad = await call(base, "PUT", `/api/accounts/${cust.id}/terms`, { terms: { priceLevel: "Platinum" }, version: cust.version }, R1);
    assert.equal(bad.status, 400);
    const on = await call(base, "PUT", `/api/accounts/${cust.id}/terms`, { terms: { priceLevel: "Contractor" }, version: cust.version }, R1);
    assert.equal(on.status, 200, JSON.stringify(on.body));
    const listed = (await call(base, "GET", "/api/customers")).body.customers.find((c) => c.id === cust.id);
    assert.equal(listed.priceLevel, "Contractor");
    // 15% off 10.00 = 8.50, plus 10% VAT = 9.35. Not flagged.
    const ok = await call(base, "POST", "/api/sales", { tender: "Card", customerId: cust.id, items: [line("A", 1, 8.5)] }, R1);
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.value.total, 9.35);
    assert.equal(ok.body.value.priceLevel, "Contractor");
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'price changed'").get().c, 0);
    // a different price IS flagged, against the level price
    await call(base, "POST", "/api/sales", { tender: "Card", customerId: cust.id, items: [line("A", 1, 7)] }, R1);
    const flag = db.prepare("SELECT detail FROM audit_log WHERE action = 'price changed'").get();
    assert.equal(JSON.parse(flag.detail).from_cents, 850);
    // a level in use cannot be removed
    const rm = await call(base, "PUT", "/api/price-levels", { levels: [{ name: "Wholesale", discountPct: 25 }] }, R1);
    assert.equal(rm.status, 409);
    // the formula: never below cost unless the level says so
    const lv = (await call(base, "GET", "/api/price-levels")).body.levels;
    assert.equal(accounts.levelPrice(10, 4, lv[0]), 8.5);
    assert.equal(accounts.levelPrice(10, 9.5, lv[0]), 9.5, "stops at cost");
    assert.equal(accounts.levelPrice(10, 9.5, lv[1]), 7.5, "this level may go below cost");
    assert.equal(accounts.levelPrice(10, 4, null), 10);
    assert.equal(accounts.levelPrice(3.33, 0, { discountPct: 10 }), 3);
  });
});

test("only managers set limits, adjust, pay out or see ageing; cashiers can check a balance and take a payment", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A");
    const boss = (await call(base, "POST", "/api/staff", { name: "Boss", role: "manager", pin: "482915" })).body.value.id;
    const till = (await call(base, "POST", "/api/staff", { name: "Till Person", role: "cashier", pin: "739204" })).body.value.id;
    const cust = await addCustomer(base);
    const cur = (await call(base, "GET", "/api/settings")).body.settings;
    await call(base, "PUT", "/api/settings", { ...cur, requireSignIn: true });
    const tok = async (id, pin) => ({ Authorization: `Bearer ${(await call(base, "POST", "/api/login", { staffId: id, pin })).body.token}` });
    const m = await tok(boss, "482915");
    const c = await tok(till, "739204");
    const terms = { terms: { enabled: true, limit: 100, termsDays: 30 }, version: cust.version };
    assert.equal((await call(base, "PUT", `/api/accounts/${cust.id}/terms`, terms, c)).status, 403);
    assert.equal((await call(base, "PUT", `/api/accounts/${cust.id}/terms`, terms, m)).status, 200);
    assert.equal((await call(base, "GET", "/api/accounts/aging", undefined, c)).status, 403);
    assert.equal((await call(base, "GET", "/api/accounts/aging", undefined, m)).status, 200);
    assert.equal((await call(base, "POST", `/api/accounts/${cust.id}/adjust`, { amount: 5, note: "x" }, c)).status, 403);
    assert.equal((await call(base, "POST", `/api/accounts/${cust.id}/payout`, { amount: 5, method: "Cash" }, c)).status, 403);
    assert.equal((await call(base, "PUT", "/api/price-levels", { levels: [] }, c)).status, 403);
    assert.equal((await call(base, "GET", `/api/accounts/${cust.id}`, undefined, c)).status, 200);
    assert.equal((await call(base, "GET", `/api/accounts/${cust.id}/history`, undefined, c)).status, 200);
    assert.equal((await call(base, "POST", "/api/sales", { tender: "Account", customerId: cust.id, items: [line("A", 1, 10)] }, c)).status, 201);
    assert.equal((await call(base, "POST", `/api/accounts/${cust.id}/payments`, { amount: 5, method: "Cash" }, c)).status, 201);
    // a stale version cannot overwrite someone else's change
    assert.equal((await call(base, "PUT", `/api/accounts/${cust.id}/terms`, terms, m)).status, 409);
  });
});

test("the VAT worksheet warns about money customers still owe", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A");
    const cust = await addCustomer(base);
    await openAccount(base, cust);
    await sellOnAccount(base, cust, 2);
    const d = today();
    const r = await call(base, "GET", `/api/accounting/vat-return?from=${d.slice(0, 8)}01&to=${d}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.value.warnings.some((w) => /owe \$22\.00 on charge accounts/.test(w)), JSON.stringify(r.body.value.warnings));
  });
});

test("an account sale's receipt carries the balance after the sale and the due date", async () => {
  await withServer(async ({ base }) => {
    await addItem(base, "A");
    const cust = await addCustomer(base);
    await openAccount(base, cust, { enabled: true, limit: 100, termsDays: 14 });
    await sellOnAccount(base, cust, 1);
    const r = await sellOnAccount(base, cust, 2);
    assert.equal(r.body.value.account.balanceAfter, 33);
    const due = new Date(Date.now() + 14 * 86400000).toLocaleDateString("en-CA");
    assert.equal(r.body.value.account.due, due);
    // a reprint from the sales list shows the same thing
    const again = (await call(base, "GET", "/api/sales")).body.sales.find((s) => s.receiptNo === r.body.value.receiptNo);
    assert.equal(again.account.balanceAfter, 33);
  });
});
