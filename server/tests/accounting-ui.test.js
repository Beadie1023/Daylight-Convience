const { test } = require("node:test");
const assert = require("node:assert/strict");
const { withServer } = require("./helpers");
const { createApi } = require("../../js/api");

// A tiny stand-in for the page: every element the screen asks for is a stub that keeps what is written to it.
function fakePage() {
  const els = {};
  const stub = (id) => els[id] || (els[id] = {
    id, innerHTML: "", value: "", checked: true, disabled: false, dataset: {}, classList: { toggle() {} },
    handlers: {}, addEventListener(type, fn) { this.handlers[type] = fn; }, querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; }
  });
  const host = stub("view-accounting");
  Object.defineProperty(host, "innerHTML", { get() { return this._h || ""; }, set(v) { this._h = v; } });
  host.querySelector = (sel) => (host._h && sel === "#acctBody" ? stub("acctBody") : null);
  return { els, document: { getElementById: stub } };
}

async function mount(base) {
  const page = fakePage();
  global.document = page.document;
  const api = createApi({
    fetch: (p, o) => fetch(base + p, o),
    storage: { getItem: () => "1", setItem() {} },
    search: "?useServer=1",
    context: () => ({ actor: "Ann", register: "R1" })
  });
  const root = { document: page.document, POSApi: api, prompt: () => null, POS_STRINGS: require("vm").runInNewContext("var window={};" + require("fs").readFileSync(require("path").join(__dirname, "..", "..", "js", "strings.js"), "utf8") + ";window.POS_STRINGS", {}) };
  const src = require("fs").readFileSync(require("path").join(__dirname, "..", "..", "js", "accounting.js"), "utf8");
  new Function("window", "module", src.replace("})(typeof window !== \"undefined\" ? window : globalThis);", "})(window);"))(root, undefined);
  return { page, ui: root.PosAccounting };
}
const settle = () => new Promise((r) => setTimeout(r, 150));

test("the Accounting screen shows the VAT return with its due date, figures and warnings", async () => {
  await withServer(async ({ base }) => {
    const call = (m, p, b) => fetch(base + p, { method: m, headers: { "Content-Type": "application/json", "X-Register": "R1", "X-Actor": "Ann" }, body: b && JSON.stringify(b) }).then((r) => r.json());
    await call("POST", "/api/products", { sku: "A", name: "Hammer", stock: 10, price: 10, cost: 4, category: "Tools" });
    await call("POST", "/api/sales", { tender: "Card", items: [{ sku: "A", qty: 2, price: 10 }] });
    const { page, ui } = await mount(base);
    ui.show();
    await settle();
    const html = page.els.acctBody.innerHTML;
    assert.match(html, /Return and payment due by \d{4}-\d{2}-\d{2}/);
    assert.match(html, /within 21 days/);
    assert.match(html, /Standard-rated supplies \(VAT included\)/);
    assert.match(html, /Output VAT/);
    assert.match(html, /<select id="acctScheme">/);
    assert.match(html, /Cash \(VAT counted/);
    assert.match(page.els.acctMsg.innerHTML, /^$/, "no error showing");
  });
});

test("the bills tab lists bills with supplier text escaped (no HTML injection)", async () => {
  await withServer(async ({ base }) => {
    await fetch(base + "/api/purchases", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ supplier: "<img src=x onerror=alert(1)>", billDate: new Date().toISOString().slice(0, 10), exAmount: 12.5, vatAmount: 1.25, reference: "A&B" }) });
    const { page, ui } = await mount(base);
    ui.show();
    await settle();
    const tabs = page.els.acctTabs;
    assert.ok(tabs && tabs.handlers.click, "the tab bar was drawn and listens for clicks");
    tabs.handlers.click({ target: { closest: () => ({ dataset: { atab: "bills" } }) } });
    await settle();
    const html = page.els.acctBody.innerHTML;
    assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"), "supplier is escaped");
    assert.ok(!html.includes("<img"), "no raw tag from the supplier name got through");
    assert.ok(html.includes("A&amp;B"));
    assert.match(html, /\$12\.50/);
    assert.match(html, /data-void="R1-B00001"/);
    assert.match(html, /Enter a bill or expense/);
    tabs.handlers.click({ target: { closest: () => ({ dataset: { atab: "profit" } }) } });
    await settle();
    assert.match(page.els.acctBody.innerHTML, /Gross profit/);
  });
  const { money } = require("../../js/accounting.js");
  assert.equal(money(123456), "$1,234.56");
  assert.equal(money(-5), "-$0.05");
  assert.equal(money(0), "$0.00");
  assert.equal(money(100000000), "$1,000,000.00");
});

test("without server mode the screen explains itself instead of failing", async () => {
  const page = fakePage();
  global.document = page.document;
  const strings = require("vm").runInNewContext("var window={};" + require("fs").readFileSync(require("path").join(__dirname, "..", "..", "js", "strings.js"), "utf8") + ";window.POS_STRINGS", {});
  const src = require("fs").readFileSync(require("path").join(__dirname, "..", "..", "js", "accounting.js"), "utf8");
  const root = { document: page.document, POSApi: { useServer: () => false }, POS_STRINGS: strings };
  new Function("window", "module", src.replace("})(typeof window !== \"undefined\" ? window : globalThis);", "})(window);"))(root, undefined);
  root.PosAccounting.show();
  assert.match(page.els.acctBody.innerHTML, /needs the shop server/);
});
