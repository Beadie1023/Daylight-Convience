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
    return { status: r.status, body: parsed };
  });
}
const R1 = { "X-Register": "R1", "X-Actor": "Ann" };
const today = () => acct.localDay(new Date().toISOString());

// A finished shop: 5% standard tax, prices include tax, plus a 2.5% "Reduced" class.
async function setupShop(base, { include = true, classes = [{ name: "Reduced", rate: 2.5 }], standard = 5 } = {}) {
  const cur = (await call(base, "GET", "/api/settings")).body.settings;
  const r = await call(base, "PUT", "/api/settings", {
    ...cur, setupComplete: true, shopName: "Test Grocer", currencyName: "Dollar", currencySymbol: "$", taxes: [{ name: "GST", rate: standard }], pricesIncludeTax: include, taxClasses: classes
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.settings;
}
async function addItem(base, sku, o = {}) {
  const r = await call(base, "POST", "/api/products", { sku, name: `Item ${sku}`, stock: 100, price: 10, cost: 4, barcode: "", category: "Food", ...o });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}
async function sell(base, items, extra = {}) {
  const r = await call(base, "POST", "/api/sales", { tender: "Card", items, ...extra }, R1);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.value.sale || r.body.value;
}

// ---- the engine ------------------------------------------------------------------------------------

test("each class is charged at its own rate, tax added to the price", () => {
  const cfg = { taxes: [{ name: "GST", rate: 10 }], pricesIncludeTax: false, classes: [{ id: "reduced", name: "Reduced", rate: 5 }] };
  const a = (taxClass) => tax.lineAmounts({ qty: 2, price: 10, taxClass }, cfg);
  assert.deepEqual(a("standard"), { exVat: 20, vat: 2, incVat: 22 });
  assert.deepEqual(a("reduced"), { exVat: 20, vat: 1, incVat: 21 });
  assert.deepEqual(a("zero"), { exVat: 20, vat: 0, incVat: 20 });
  assert.deepEqual(a("exempt"), { exVat: 20, vat: 0, incVat: 20 });
});

test("tax-included prices: the shelf price is the total, the tax is worked out of it", () => {
  const cfg = { taxes: [{ name: "GST", rate: 10 }], pricesIncludeTax: true, classes: [{ id: "reduced", name: "Reduced", rate: 5 }] };
  assert.deepEqual(tax.lineAmounts({ qty: 1, price: 11, taxClass: "standard" }, cfg), { exVat: 10, vat: 1, incVat: 11 });
  assert.deepEqual(tax.lineAmounts({ qty: 1, price: 10.5, taxClass: "reduced" }, cfg), { exVat: 10, vat: 0.5, incVat: 10.5 });
  assert.deepEqual(tax.lineAmounts({ qty: 1, price: 4, taxClass: "zero" }, cfg), { exVat: 4, vat: 0, incVat: 4 });
});

test("old lines that only say exempt still work, and an unknown class is never left untaxed", () => {
  const cfg = { taxes: [{ name: "VAT", rate: 10 }], pricesIncludeTax: false, classes: [] };
  assert.equal(tax.lineClass({ exempt: true }), "exempt");
  assert.equal(tax.lineClass({}), "standard");
  assert.equal(tax.lineAmounts({ qty: 1, price: 10, exempt: true }, cfg).vat, 0);
  assert.equal(tax.lineAmounts({ qty: 1, price: 10, taxClass: "deleted-class" }, cfg).vat, 1);
});

test("the receipt breakdown groups lines by class, standard first, exempt last", () => {
  const cfg = { taxes: [{ name: "GST", rate: 10 }], pricesIncludeTax: false, classes: [{ id: "reduced", name: "Reduced", rate: 5 }] };
  const b = tax.breakdown([{ qty: 1, price: 10, taxClass: "exempt" }, { qty: 1, price: 10, taxClass: "reduced" }, { qty: 1, price: 10 }], cfg);
  assert.deepEqual(b.map((g) => g.cls), ["standard", "reduced", "exempt"]);
  assert.equal(b[0].vat, 1);
  assert.equal(b[1].vat, 0.5);
});

// ---- settings ---------------------------------------------------------------------------------------

test("settings: classes need a name and a rate, cannot reuse a built-in name, and cannot be removed while items use them", async () => {
  await withServer(async ({ base }) => {
    const cur = (await call(base, "GET", "/api/settings")).body.settings;
    const put = (taxClasses) => call(base, "PUT", "/api/settings", { ...cur, setupComplete: true, shopName: "Test Grocer", currencyName: "Dollar", currencySymbol: "$", taxes: [{ name: "GST", rate: 5 }], taxClasses });
    assert.equal((await put([{ name: "", rate: 5 }])).status, 400);
    assert.equal((await put([{ name: "Reduced", rate: 150 }])).status, 400);
    assert.equal((await put([{ name: "Exempt", rate: 0 }])).status, 400);
    assert.equal((await put([{ name: "Reduced", rate: 2 }, { name: "reduced", rate: 3 }])).status, 400);
    const ok = await put([{ name: "Reduced rate", rate: 2.5 }]);
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.settings.taxClasses, [{ id: "reduced-rate", name: "Reduced rate", rate: 2.5 }]);
    await addItem(base, "R1", { taxClass: "reduced-rate" });
    const removed = await put([]);
    assert.equal(removed.status, 400);
    assert.match(JSON.stringify(removed.body), /still in the tax class/);
  });
});

// ---- items ------------------------------------------------------------------------------------------

test("items: a class must exist; exempt stays in step with the class; old clients that send only exempt still work", async () => {
  await withServer(async ({ base }) => {
    await setupShop(base);
    const bad = await call(base, "POST", "/api/products", { sku: "X", name: "X", stock: 1, price: 1, cost: 1, taxClass: "nope" });
    assert.equal(bad.status, 400);
    const milk = await addItem(base, "MILK", { taxClass: "zero" });
    assert.equal((milk.value || milk).taxClass, "zero");
    const salt = await addItem(base, "SALT", { exempt: true });
    assert.equal((salt.value || salt).taxClass, "exempt");
    assert.equal((salt.value || salt).exempt, true);
    const list = (await call(base, "GET", "/api/products")).body;
    const rows = list.value || list.products || list;
    assert.equal(rows.find((p) => p.sku === "MILK").exempt, false);
    assert.equal(rows.find((p) => p.sku === "MILK").taxClass, "zero");
  });
});

// ---- sales and returns ------------------------------------------------------------------------------

test("a mixed basket is taxed per item and each line remembers its class", async () => {
  await withServer(async ({ base, db }) => {
    await setupShop(base, { include: false, standard: 10, classes: [{ name: "Reduced", rate: 5 }] });
    await addItem(base, "STD", { price: 10 });
    await addItem(base, "RED", { price: 10, taxClass: "reduced" });
    await addItem(base, "ZERO", { price: 10, taxClass: "zero" });
    await addItem(base, "EXM", { price: 10, taxClass: "exempt" });
    const s = await sell(base, [{ sku: "STD", qty: 1, price: 10 }, { sku: "RED", qty: 1, price: 10 }, { sku: "ZERO", qty: 1, price: 10 }, { sku: "EXM", qty: 1, price: 10 }]);
    assert.equal(s.subtotal, 40);
    assert.equal(s.vat, 1.5);
    assert.equal(s.total, 41.5);
    const lines = db.prepare("SELECT sku, tax_class, tax_cents, exempt FROM sale_lines ORDER BY id").all();
    assert.deepEqual(lines.map((l) => [l.sku, l.tax_class, l.tax_cents, l.exempt]), [["STD", "standard", 100, 0], ["RED", "reduced", 50, 0], ["ZERO", "zero", 0, 0], ["EXM", "exempt", 0, 1]]);
  });
});

test("changing an item's class later does not change what an old sale was charged", async () => {
  await withServer(async ({ base, db }) => {
    await setupShop(base, { include: false, standard: 10, classes: [] });
    const item = await addItem(base, "A", { price: 10 });
    await sell(base, [{ sku: "A", qty: 1, price: 10 }]);
    const p = { ...(item.value || item), version: db.prepare("SELECT version FROM products WHERE sku = 'A'").get().version };
    const up = await call(base, "PUT", `/api/products/A`, { version: p.version, product: { ...p, taxClass: "zero" } }, R1);
    assert.ok([200, 201].includes(up.status), JSON.stringify(up.body));
    assert.equal(db.prepare("SELECT tax_class FROM sale_lines WHERE sku = 'A'").get().tax_class, "standard");
    assert.equal(db.prepare("SELECT tax_cents FROM sale_lines WHERE sku = 'A'").get().tax_cents, 100);
  });
});

test("returning a reduced-rate item refunds its tax at the reduced rate", async () => {
  await withServer(async ({ base }) => {
    await setupShop(base, { include: true, standard: 10, classes: [{ name: "Reduced", rate: 5 }] });
    await addItem(base, "RED", { price: 10.5, taxClass: "reduced" });
    await addItem(base, "STD", { price: 11 });
    const s = await sell(base, [{ sku: "RED", qty: 1, price: 10.5 }, { sku: "STD", qty: 1, price: 11 }]);
    assert.equal(s.total, 21.5);
    const r = await call(base, "POST", `/api/sales/${s.receiptNo}/return`, { lines: [{ sku: "RED", qty: 1 }], reason: "Damaged" }, R1);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const ret = r.body.value.sale.returns[0];
    assert.equal(ret.refund, 10.5);
    assert.equal(ret.vat, 0.5);
    assert.equal(ret.exVat, 10);
  });
});

// ---- the VAT return ---------------------------------------------------------------------------------

test("the VAT worksheet reports standard, reduced, zero-rated and exempt sales on separate lines", async () => {
  await withServer(async ({ base }) => {
    await setupShop(base, { include: true, standard: 10, classes: [{ name: "Reduced", rate: 5 }] });
    await addItem(base, "STD", { price: 11 });
    await addItem(base, "RED", { price: 10.5, taxClass: "reduced" });
    await addItem(base, "ZERO", { price: 4, taxClass: "zero" });
    await addItem(base, "EXM", { price: 3, taxClass: "exempt" });
    await sell(base, [{ sku: "STD", qty: 1, price: 11 }, { sku: "RED", qty: 1, price: 10.5 }, { sku: "ZERO", qty: 1, price: 4 }, { sku: "EXM", qty: 1, price: 3 }]);
    const r = await call(base, "GET", `/api/accounting/vat-return?from=${today()}&to=${today()}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const o = (r.body.vatReturn || r.body.value || r.body).output || (r.body.vatReturn || r.body).output;
    assert.equal(o.zeroRatedCents, 400);
    assert.equal(o.exemptCents, 300);
    assert.equal(o.standardInclCents, 1100);
    assert.equal(o.standardFormVatCents, 100);
    assert.equal(o.reduced.length, 1);
    assert.equal(o.reduced[0].inclCents, 1050);
    assert.equal(o.reduced[0].formVatCents, 50);
    assert.equal(o.formVatCents, 150);
  });
});

test("a refund and a voided sale come off the right class on the VAT worksheet", async () => {
  await withServer(async ({ base }) => {
    await setupShop(base, { include: true, standard: 10, classes: [] });
    await addItem(base, "STD", { price: 11 });
    await addItem(base, "ZERO", { price: 4, taxClass: "zero" });
    const a = await sell(base, [{ sku: "STD", qty: 1, price: 11 }, { sku: "ZERO", qty: 1, price: 4 }]);
    await call(base, "POST", `/api/sales/${a.receiptNo}/return`, { lines: [{ sku: "ZERO", qty: 1 }], reason: "Wrong item" }, R1);
    const b = await sell(base, [{ sku: "ZERO", qty: 2, price: 4 }]);
    await call(base, "POST", `/api/sales/${b.receiptNo}/void`, { reason: "Rung twice" }, R1);
    const r = await call(base, "GET", `/api/accounting/vat-return?from=${today()}&to=${today()}`);
    const o = (r.body.vatReturn || r.body.value || r.body).output;
    assert.equal(o.zeroRatedCents, 0);
    assert.equal(o.standardInclCents, 1100);
  });
});

// ---- old data ---------------------------------------------------------------------------------------

test("after an item's class is edited, the item itself charges the new class on the next sale", async () => {
  await withServer(async ({ base }) => {
    await setupShop(base, { include: false, standard: 10, classes: [] });
    const item = await addItem(base, "A", { price: 10 });
    const p = item.value || item;
    await call(base, "PUT", "/api/products/A", { version: p.version, product: { ...p, taxClass: "zero" } }, R1);
    const s = await sell(base, [{ sku: "A", qty: 1, price: 10 }]);
    assert.equal(s.vat, 0);
    assert.equal(s.total, 10);
  });
});
