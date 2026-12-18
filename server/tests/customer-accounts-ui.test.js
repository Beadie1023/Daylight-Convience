const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const accounts = require("../accounts");

const root = path.join(__dirname, "..", "..");

// Pull one top-level function out of app.js so the till's own code is what gets tested.
function extract(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} not found in app.js`);
  let depth = 0, i = src.indexOf("{", start);
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) break;
  }
  return src.slice(start, i + 1);
}

test("the till's price-level formula gives the same price as the server's", () => {
  const app = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const ctx = vm.createContext({ Math, Number });
  vm.runInContext(extract(app, "levelPrice"), ctx);
  const levels = [null, { discountPct: 0 }, { discountPct: 15 }, { discountPct: 33.3, floorAtCost: true }, { discountPct: 25, floorAtCost: false }, { discountPct: 100 }, { discountPct: 7.5 }];
  let checked = 0;
  for (const level of levels) {
    for (const list of [0, 0.01, 1, 3.33, 9.99, 10, 12.5, 49.95, 100, 1234.56]) {
      for (const cost of [0, 0.5, 4, 9.5, list, list * 2]) {
        assert.equal(ctx.levelPrice(list, cost, level), accounts.levelPrice(list, cost, level), `list ${list} cost ${cost} level ${JSON.stringify(level)}`);
        checked += 1;
      }
    }
  }
  assert.ok(checked > 300);
});

// A page with just enough in it to run the screens' own code and see what they draw.
function fakePage(extra) {
  const els = {};
  const el = (id) => (els[id] = els[id] || { id, innerHTML: "", value: "", checked: false, classList: { toggle() {}, add() {}, remove() {} }, querySelector: () => null, addEventListener() {} });
  const calls = { modal: [], alerts: [], printed: 0 };
  const sandbox = {
    window: null, console, Math, Date, Number, String, Object, Array, JSON, Promise,
    document: { getElementById: el, addEventListener() {}, querySelector: () => null, documentElement: { classList: { add() {}, remove() {} } } },
    esc: (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
    state: { customers: [{ id: "s1", name: "Joe <Plumbing>", phone: "555", version: 3 }], priceLevels: [{ name: "Contractor", discountPct: 15 }], settings: { storeName: "Shop" } },
    isManager: () => true,
    openModal: (html) => calls.modal.push(html),
    closeModal() {},
    refreshCatalog: () => Promise.resolve(),
    alert: (m) => calls.alerts.push(m),
    confirm: () => true,
    ...extra
  };
  sandbox.window = sandbox;
  sandbox.window.print = () => { calls.printed += 1; };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "js", "customer-accounts.js"), "utf8"), sandbox);
  return { sandbox, calls, els };
}

const account = {
  customerId: "s1", name: "Joe <Plumbing>", enabled: true, limitCents: 10000, termsDays: 30, priceLevel: "Contractor",
  balanceCents: 2200, owedCents: 2200, creditCents: 0, availableCents: 7800, overLimit: false, overdueCents: 700,
  buckets: { current: 1500, d30: 700, d60: 0, d90: 0, over90: 0 }, invoices: [], lastPayment: { at: new Date().toISOString(), amountCents: 500, method: "Cash" },
  entries: [{ number: "R1-A00002", kind: "payment", amountCents: -500, method: "Cash", sale: "", return: "", reference: "", note: "", by: "Ann", at: new Date().toISOString() },
    { number: "R1-A00001", kind: "charge", amountCents: 2700, method: "", sale: "R1-00007", return: "", reference: "", note: "", by: "Ann", at: new Date().toISOString() }]
};

test("the account panel draws the balance, buttons for a manager, and escapes names", async () => {
  const api = { getAccount: async () => account };
  const { sandbox, calls } = fakePage({});
  sandbox.POSApi = api;
  sandbox.window.PosCustomerAccounts.open("s1");
  await new Promise((r) => setTimeout(r, 10));
  const html = calls.modal[0];
  assert.ok(html, "the panel opened");
  assert.match(html, /Joe &lt;Plumbing&gt;/);
  assert.match(html, /\$22\.00/);
  assert.match(html, /Overdue/);
  assert.match(html, /\$78\.00/, "available credit");
  assert.match(html, /Take payment/);
  assert.match(html, /Account terms/);
  assert.match(html, /Sale on account/);
  assert.doesNotMatch(html, /Joe <Plumbing>/);
});

test("a cashier sees the balance and can take a payment, but not the manager buttons", async () => {
  const { sandbox, calls } = fakePage({ isManager: () => false });
  sandbox.POSApi = { getAccount: async () => account };
  sandbox.window.PosCustomerAccounts.open("s1");
  await new Promise((r) => setTimeout(r, 10));
  const html = calls.modal[0];
  assert.match(html, /Take payment/);
  assert.doesNotMatch(html, /Account terms/);
  assert.doesNotMatch(html, /Adjust/);
});

test("the accounts screen draws ageing and the price levels", async () => {
  const { sandbox, els } = fakePage({});
  const host = { innerHTML: "", querySelector: () => null, addEventListener() {} };
  sandbox.document.getElementById = (id) => (id === "view-accounts" ? host : (els[id] = els[id] || { id, innerHTML: "", value: "", checked: false }));
  sandbox.POSApi = {
    getAging: async () => ({ asAt: "2026-11-29", customers: [{ customerId: "s1", name: "Joe", phone: "555", termsDays: 30, balanceCents: 1800, overdueCents: 700, current: 1100, d30: 700, d60: 0, d90: 0, over90: 0 }], credits: [{ customerId: "s2", name: "Kay", creditCents: 500 }], totals: { balanceCents: 1800, current: 1100, d30: 700, d60: 0, d90: 0, over90: 0 }, note: "n" }),
    getPriceLevels: async () => [{ name: "Contractor", discountPct: 15, floorAtCost: true }]
  };
  host.querySelector = () => ({}); // pretend it is already built so showAccounts does not rebuild around the stubs
  els.acctAging = { innerHTML: "" }; els.acctLevels = { innerHTML: "" }; els.agDate = { value: "2026-11-29" };
  sandbox.window.PosCustomerAccounts.showAccounts();
  await new Promise((r) => setTimeout(r, 20));
  assert.match(els.acctAging.innerHTML, /\$18\.00/);
  assert.match(els.acctAging.innerHTML, /Store credit held/);
  assert.match(els.acctLevels.innerHTML, /Contractor/);
  assert.match(els.acctLevels.innerHTML, /never below cost/);
});

test("a statement prints with the opening balance, each line and the closing balance", async () => {
  const st = { customer: { id: "s1", name: "Joe", phone: "555", address: "Nassau", taxId: "", email: "" }, from: "2026-09-01", to: "2026-11-29", termsDays: 30, limitCents: 10000,
    openingCents: 1100, lines: [{ number: "R1-A00003", kind: "charge", amountCents: 2200, method: "", sale: "R1-00009", return: "", reference: "", note: "", by: "Ann", at: "2026-10-01T15:00:00.000Z", runningCents: 3300 },
      { number: "R1-A00004", kind: "payment", amountCents: -500, method: "Cheque", sale: "", return: "", reference: "1042", note: "", by: "Ann", at: "2026-10-05T15:00:00.000Z", runningCents: 2800 }],
    closingCents: 2800, buckets: { current: 2800, d30: 0, d60: 0, d90: 0, over90: 0 }, invoices: [], creditCents: 0 };
  const { sandbox, calls, els } = fakePage({});
  sandbox.POSApi = { getStatement: async () => st, getAccount: async () => account };
  els.printRoot = { innerHTML: "" }; els.pageStyle = { textContent: "" };
  sandbox.window.PosCustomerAccounts.open("s1");
  await new Promise((r) => setTimeout(r, 10));
  // click Statement, then Print
  els.acStatement.onclick();
  await new Promise((r) => setTimeout(r, 10));
  const html = calls.modal.at(-1);
  assert.match(html, /Balance brought forward/);
  assert.match(html, /Cheque 1042/);
  assert.match(html, /\$28\.00/);
  els.stPrint.onclick();
  assert.match(els.printRoot.innerHTML, /STATEMENT/);
  assert.match(els.printRoot.innerHTML, /Balance due/);
  assert.equal(calls.printed, 1);
  assert.equal(els.pageStyle.textContent, "@page{size:letter;margin:.5in}");
});
