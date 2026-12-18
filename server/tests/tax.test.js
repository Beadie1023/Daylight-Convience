const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const tax = require("../tax");

// Pull the till's own money functions out of app.js, so this test compares the
// server against the code the shop actually uses today.
function tillFunctions() {
  const src = fs.readFileSync(path.join(__dirname, "..", "..", "app.js"), "utf8");
  const grab = (startMarker) => {
    const i = src.indexOf(startMarker);
    assert.ok(i >= 0, `${startMarker} not found in app.js`);
    const j = src.indexOf("\n}\n", i) + 3;
    return src.slice(i, j);
  };
  // netEx / netVat are one-liners in app.js
  const lines = src.split("\n");
  const netExLine = lines.find((l) => l.startsWith("function netEx(o)"));
  const netVatLine = lines.find((l) => l.startsWith("function netVat(o)"));
  const make = new Function("ENGINE", `
    const VAT_RATE = 0.10;
    const window = { POSTax: ENGINE };
    const taxConfig = () => window.POSTax.LEGACY_CONFIG;
    const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    ${grab("function lineAmounts(item)")}
    ${netExLine}
    ${netVatLine}
    function cartTotals(items, discountIn) {
      const lines = items.map(lineAmounts);
      const subtotal = r2(lines.reduce((s, l) => s + l.exVat, 0));
      const vat = r2(lines.reduce((s, l) => s + l.vat, 0));
      const discount = r2(Math.min(Number(discountIn) || 0, subtotal + vat));
      const total = r2(Math.max(0, subtotal + vat - discount));
      return { subtotal, vat, discount, total };
    }
    return { lineAmounts, cartTotals, netEx, netVat };
  `);
  return make(require("../../js/tax-engine.js"));
}

// Small deterministic random numbers so a failure can be repeated.
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

test("the server's totals match the till's own code on thousands of random sales", () => {
  const till = tillFunctions();
  const rand = rng(12345);
  const cfg = { taxes: [{ name: "VAT", rate: 10 }], pricesIncludeTax: false };
  for (let n = 0; n < 5000; n++) {
    const lines = Array.from({ length: 1 + Math.floor(rand() * 6) }, () => ({
      qty: Math.round(rand() * 20000) / 1000 + 0.001,
      price: Math.round(rand() * 50000) / 100,
      exempt: rand() < 0.1
    }));
    const discount = rand() < 0.4 ? Math.round(rand() * 5000) / 100 : 0;
    const mine = tax.computeSale(lines, discount, cfg);
    const theirs = till.cartTotals(lines, discount);
    assert.deepEqual(
      { subtotal: mine.subtotal, vat: mine.vat, discount: mine.discount, total: mine.total },
      theirs,
      `sale #${n} ${JSON.stringify({ lines, discount })}`
    );
    lines.forEach((l, i) => assert.deepEqual(mine.lines[i], till.lineAmounts(l)));
    assert.deepEqual(tax.netOfDiscount(theirs), { netEx: till.netEx(theirs), netVat: till.netVat(theirs) });
  }
});

test("a known sale: 10% VAT added, discount reduces the VAT", () => {
  const cfg = tax.LEGACY_CONFIG;
  const s = tax.computeSale([{ qty: 2, price: 3.25 }, { qty: 10, price: 0.55 }], 1.5, cfg);
  assert.equal(s.subtotal, 12);
  assert.equal(s.vat, 1.2);
  assert.equal(s.discount, 1.5);
  assert.equal(s.total, 11.7);
  const n = tax.netOfDiscount(s);
  assert.equal(n.netEx, 10.64);
  assert.equal(n.netVat, 1.06);
  assert.equal(r(n.netEx + n.netVat), s.total);
});

function r(x) { return Math.round(x * 100) / 100; }

test("the discount can never take the total below zero", () => {
  const s = tax.computeSale([{ qty: 1, price: 10 }], 999, tax.LEGACY_CONFIG);
  assert.equal(s.discount, 11);
  assert.equal(s.total, 0);
  assert.deepEqual(tax.netOfDiscount(s), { netEx: 0, netVat: 0 });
});

test("exempt lines carry no tax", () => {
  const s = tax.computeSale([{ qty: 3, price: 5, exempt: true }], 0, tax.LEGACY_CONFIG);
  assert.equal(s.vat, 0);
  assert.equal(s.total, 15);
});

test("prices that already include tax: the shelf price is what the customer pays", () => {
  const cfg = { taxes: [{ name: "Sales tax", rate: 5 }], pricesIncludeTax: true };
  const s = tax.computeSale([{ qty: 1, price: 10.5 }, { qty: 2, price: 3.15 }], 0, cfg);
  assert.equal(s.total, 16.8);
  assert.equal(s.subtotal + s.vat, 16.8);
  assert.equal(s.lines[0].exVat, 10);
  assert.equal(s.lines[0].vat, 0.5);
  assert.equal(s.lines[0].incVat, 10.5);
  // an exempt line in an included-tax shop is the price, with no tax inside it
  const e = tax.computeSale([{ qty: 1, price: 4, exempt: true }], 0, cfg);
  assert.deepEqual(e.lines[0], { exVat: 4, vat: 0, incVat: 4 });
  // a discount comes off what the customer pays
  const d = tax.computeSale([{ qty: 1, price: 10.5 }], 1, cfg);
  assert.equal(d.total, 9.5);
});

test("several named taxes are charged together", () => {
  const cfg = { taxes: [{ name: "State", rate: 4 }, { name: "City", rate: 2.5 }], pricesIncludeTax: false };
  const s = tax.computeSale([{ qty: 1, price: 100 }], 0, cfg);
  assert.equal(s.vat, 6.5);
  assert.equal(s.total, 106.5);
});

test("a shop that has not finished setup uses the till's 10% VAT; one that has uses its own tax settings", () => {
  assert.deepEqual(tax.configFromSettings({ setupComplete: false, taxes: [] }), tax.LEGACY_CONFIG);
  assert.deepEqual(tax.configFromSettings({ setupComplete: true, taxes: [{ name: "GST", rate: 7 }], pricesIncludeTax: true }),
    { taxes: [{ name: "GST", rate: 7 }], pricesIncludeTax: true, classes: [] });
  assert.equal(tax.configFromSettings({ setupComplete: true, taxes: [{ name: "Zero", rate: 0 }] }).taxes[0].rate, 0);
});

test("dollars and cents convert without drift", () => {
  for (const d of [0.1 + 0.2, 1.005, 19.99, 0.285, 1234567.89]) {
    const rounded = tax.r2(d);
    assert.equal(tax.toDollars(tax.toCents(rounded)), rounded);
  }
});
