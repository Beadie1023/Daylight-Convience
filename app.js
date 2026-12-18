const VAT_RATE = 0.10;
// Server mode (see js/api.js) is off unless switched on with ?useServer=1. When on,
// this register keeps its sales etc. under its own key and never touches the old data.
const USE_SERVER = Boolean(window.POSApi && window.POSApi.useServer());
let serverSettings = null;       // shop settings as last read from the server (server mode)
let serverRequireSignIn = false; // whether the shop requires staff sign-in (server mode)
const STORAGE_KEY = USE_SERVER ? "posServerMode.v1" : "faithAvePos.v1";
const bootSavedAt = (() => { try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}").savedAt || 0; } catch (e) { return 0; } })();
let folderChecked = false, startupCheckPending = true;
let serverCatalogLoaded = false; // true once the shop server has answered with its item list (even an empty one)
let outboxObj = null; // declared up here: the server-mode start-up (and the status bar) reads it before the rest of the file has run
let dirHandle2 = null, folder2Status = "none", folder2Error = "", lastFolder2Day = "", gateSkipped = false;
let dirHandle = null, writeTimer = null, folderStatus = "none", lastFolderBackupDay = "", folderError = "";
const DEFAULT_USERS = [{ id: "u1", name: "Manager", pin: "1234", role: "manager" }];
function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

function sha256(ascii) {
  const rr = (v, a) => (v >>> a) | (v << (32 - a));
  const maxWord = 2 ** 32;
  let result = "";
  const words = [];
  const bitLen = ascii.length * 8;
  let hash = (sha256.h = sha256.h || []);
  const k = (sha256.k = sha256.k || []);
  let pc = k.length;
  const comp = {};
  for (let c = 2; pc < 64; c++) {
    if (!comp[c]) {
      for (let i = 0; i < 313; i += c) comp[i] = c;
      hash[pc] = (Math.pow(c, 0.5) * maxWord) | 0;
      k[pc++] = (Math.pow(c, 1 / 3) * maxWord) | 0;
    }
  }
  ascii += "\x80";
  while (ascii.length % 64 - 56) ascii += "\x00";
  for (let i = 0; i < ascii.length; i++) {
    const j = ascii.charCodeAt(i);
    if (j >> 8) return "";
    words[i >> 2] |= j << (((3 - i) % 4) * 8);
  }
  words[words.length] = (bitLen / maxWord) | 0;
  words[words.length] = bitLen;
  for (let j = 0; j < words.length;) {
    const w = words.slice(j, (j += 16));
    const old = hash;
    hash = hash.slice(0, 8);
    for (let i = 0; i < 64; i++) {
      const w15 = w[i - 15], w2 = w[i - 2];
      const a = hash[0], e = hash[4];
      const t1 = hash[7] + (rr(e, 6) ^ rr(e, 11) ^ rr(e, 25)) + ((e & hash[5]) ^ (~e & hash[6])) + k[i] +
        (w[i] = i < 16 ? w[i] : (w[i - 16] + (rr(w15, 7) ^ rr(w15, 18) ^ (w15 >>> 3)) + w[i - 7] + (rr(w2, 17) ^ rr(w2, 19) ^ (w2 >>> 10))) | 0);
      const t2 = (rr(a, 2) ^ rr(a, 13) ^ rr(a, 22)) + ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));
      hash = [(t1 + t2) | 0].concat(hash);
      hash[4] = (hash[4] + t1) | 0;
    }
    for (let i = 0; i < 8; i++) hash[i] = (hash[i] + old[i]) | 0;
  }
  for (let i = 0; i < 8; i++) for (let j = 3; j + 1; j--) {
    const b = (hash[i] >> (j * 8)) & 255;
    result += (b < 16 ? 0 : "") + b.toString(16);
  }
  return result;
}
function newSalt() {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
}
function hashPin(pin, salt) {
  let h = sha256(`${salt}:${pin}`);
  for (let i = 0; i < 2000; i++) h = sha256(h + salt);
  return h;
}
function upgradeUser(u) {
  if (u.pin !== undefined) {
    u.salt = newSalt();
    u.hash = hashPin(String(u.pin), u.salt);
    delete u.pin;
  }
}
function isWeakPin(p) {
  return /^(\d)\1+$/.test(p) || ["1234", "12345", "123456", "1234567", "12345678", "4321", "0123", "2580", "1212", "6969"].includes(p);
}

function starterCustomers() {
  const base = [{ id: "c1", name: "Walk-in", phone: "", bin: "", notes: "Default counter customer" }];
  const seed = USE_SERVER ? [] : (window.SEED_CUSTOMERS || []); // a server till shows only what the shop server sends
  return base.concat(seed.map((c, i) => ({ id: `q${i + 1}`, name: c.name, phone: c.phone, bin: c.bin, notes: c.notes })));
}
function starterProducts() {
  // A till connected to the shop server shows only the server's items. Showing the built-in sample items for a moment
  // (they flashed up, then vanished) could let someone ring up an item that does not exist.
  if (USE_SERVER) return [];
  const seed = window.SEED_PRODUCTS;
  return seed && seed.length ? seed.map((p) => ({ ...p, exempt: false })) : DEFAULT_PRODUCTS.map((p) => ({ ...p }));
}
const DEFAULT_PRODUCTS = [
  { sku: "TLS-1001", barcode: "2011001001", name: "16 oz Claw Hammer", category: "Tools", stock: 24, cost: 8.40, price: 14.99 },
  { sku: "TLS-1002", barcode: "2011001002", name: "25 ft Tape Measure", category: "Tools", stock: 40, cost: 4.10, price: 8.49 },
  { sku: "TLS-1003", barcode: "2011001003", name: "8-in-1 Screwdriver", category: "Tools", stock: 32, cost: 5.20, price: 9.99 },
  { sku: "TLS-1004", barcode: "2011001004", name: "Adjustable Wrench 10\"", category: "Tools", stock: 18, cost: 7.80, price: 13.49 },
  { sku: "FST-2001", barcode: "2012001001", name: "1 lb 8d Common Nails", category: "Fasteners", stock: 80, cost: 2.10, price: 4.29 },
  { sku: "FST-2002", barcode: "2012001002", name: "1 lb Drywall Screws", category: "Fasteners", stock: 70, cost: 2.40, price: 4.79 },
  { sku: "FST-2003", barcode: "2012001003", name: "Box Wood Screws #8", category: "Fasteners", stock: 55, cost: 3.10, price: 6.49 },
  { sku: "PLB-3001", barcode: "2013001001", name: "1/2\" PVC Elbow", category: "Plumbing", stock: 120, cost: 0.28, price: 0.89 },
  { sku: "PLB-3002", barcode: "2013001002", name: "1/2\" PVC Coupling", category: "Plumbing", stock: 110, cost: 0.22, price: 0.69 },
  { sku: "PLB-3003", barcode: "2013001003", name: "Teflon Tape Roll", category: "Plumbing", stock: 60, cost: 0.55, price: 1.49 },
  { sku: "PLB-3004", barcode: "2013001004", name: "Washer Supply Line", category: "Plumbing", stock: 22, cost: 5.40, price: 11.99 },
  { sku: "ELC-4001", barcode: "2014001001", name: "12/2 NM Wire 25 ft", category: "Electrical", stock: 16, cost: 18.20, price: 32.99 },
  { sku: "ELC-4002", barcode: "2014001002", name: "Duplex Outlet 15A", category: "Electrical", stock: 90, cost: 0.70, price: 1.79 },
  { sku: "ELC-4003", barcode: "2014001003", name: "Single Pole Switch", category: "Electrical", stock: 75, cost: 0.80, price: 1.99 },
  { sku: "ELC-4004", barcode: "2014001004", name: "LED A19 Bulb 9W", category: "Electrical", stock: 64, cost: 1.40, price: 3.49 },
  { sku: "PNT-5001", barcode: "2015001001", name: "Interior Latex Gallon", category: "Paint", stock: 20, cost: 16.50, price: 29.99 },
  { sku: "PNT-5002", barcode: "2015001002", name: "2\" Angle Brush", category: "Paint", stock: 36, cost: 3.20, price: 6.99 },
  { sku: "PNT-5003", barcode: "2015001003", name: "9\" Roller Cover", category: "Paint", stock: 40, cost: 2.10, price: 4.49 },
  { sku: "LMB-6001", barcode: "2016001001", name: "2x4x8 Pressure Treated", category: "Lumber", stock: 48, cost: 4.80, price: 8.75 },
  { sku: "LMB-6002", barcode: "2016001002", name: "1/2\" Plywood 4x8", category: "Lumber", stock: 18, cost: 18.00, price: 32.50 },
  { sku: "HDW-7001", barcode: "2017001001", name: "3\" Door Hinge Pair", category: "Hardware", stock: 28, cost: 4.60, price: 9.49 },
  { sku: "HDW-7002", barcode: "2017001002", name: "Entry Lockset", category: "Hardware", stock: 12, cost: 22.00, price: 39.99 },
  { sku: "HDW-7003", barcode: "2017001003", name: "Padlock 40 mm", category: "Hardware", stock: 30, cost: 5.10, price: 9.99 },
  { sku: "GRD-8001", barcode: "2018001001", name: "Garden Hose 50 ft", category: "Garden", stock: 10, cost: 14.00, price: 24.99 },
  { sku: "GRD-8002", barcode: "2018001002", name: "Round Point Shovel", category: "Garden", stock: 14, cost: 9.20, price: 17.49 }
];

const ST_RE = /^st[-_ ]?(\d.*)$/i;
const DEFAULT_SETTINGS = {
  storeName: "",
  legalName: "",
  addr1: "",
  addr2: "",
  phone: "",
  email: "",
  vatNo: "",
  cashier: "Front Counter",
  vatPct: 10,
  footer: "Thank you for shopping with us",
  registerId: "REG-01",
  drawerType: "",
  drawerOnCash: true
};

function money(n) {
  return (Math.round((Number(n) || 0) * 100) / 100).toFixed(2);
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        products: (parsed.products?.length ? parsed.products : starterProducts()).map((p) => ({ ...p, exempt: false })),
        customers: parsed.customers || [],
        sales: parsed.sales || [],
        holds: parsed.holds || [],
        settings: { ...DEFAULT_SETTINGS, ...parsed.settings, vatPct: 10 },
        seq: parsed.seq || 1001,
        users: parsed.users?.length ? parsed.users : DEFAULT_USERS.map((u) => ({ ...u })),
        audit: Array.isArray(parsed.audit) ? parsed.audit : [],
        security: { fails: 0, until: 0, ...(parsed.security || {}) },
        lastBackupAt: parsed.lastBackupAt || 0,
        recovery: parsed.recovery || null,
        quotes: Array.isArray(parsed.quotes) ? parsed.quotes : [],
        quoteSeq: parsed.quoteSeq || 1001,
        shifts: Array.isArray(parsed.shifts) ? parsed.shifts : [],
        counts: Array.isArray(parsed.counts) ? parsed.counts : [],
        receipts: Array.isArray(parsed.receipts) ? parsed.receipts : [],
        layaways: Array.isArray(parsed.layaways) ? parsed.layaways : [],
        layawaySeq: parsed.layawaySeq || 1001,
        layawayPolicy: { depositPct: 20, termDays: 60, cancelFeePct: 10, ...(parsed.layawayPolicy || {}) }
      };
    }
  } catch (err) {
    console.warn("Could not restore POS data", err);
  }
  return {
    products: starterProducts(),
    customers: starterCustomers(),
    sales: [],
    holds: [],
    settings: { ...DEFAULT_SETTINGS },
    seq: 1001,
    users: DEFAULT_USERS.map((u) => ({ ...u })),
    audit: [],
    security: { fails: 0, until: 0 },
    lastBackupAt: 0,
    recovery: null,
    quotes: [],
    quoteSeq: 1001,
    shifts: [],
    counts: [],
    receipts: [],
    layaways: [],
    layawaySeq: 1001,
    layawayPolicy: { depositPct: 20, termDays: 60, cancelFeePct: 10 }
  };
}

function snapshotState() {
  return {
    products: USE_SERVER ? [] : state.products,
    customers: USE_SERVER ? [] : state.customers,
    sales: USE_SERVER ? [] : state.sales,
    holds: USE_SERVER ? [] : state.holds,
    settings: state.settings,
    seq: state.seq,
    users: state.users,
    audit: state.audit,
    security: state.security,
    lastBackupAt: state.lastBackupAt,
    recovery: state.recovery,
    quotes: USE_SERVER ? [] : state.quotes,
    quoteSeq: state.quoteSeq,
    shifts: USE_SERVER ? [] : state.shifts,
    counts: USE_SERVER ? [] : state.counts,
    receipts: USE_SERVER ? [] : state.receipts,
    layaways: USE_SERVER ? [] : state.layaways,
    layawaySeq: state.layawaySeq,
    layawayPolicy: state.layawayPolicy,
    savedAt: Date.now()
  };
}
function saveState() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshotState()));
  scheduleFileWrite();
}

const state = loadState();
state.users.forEach(upgradeUser);
Object.keys(state.settings).forEach((k) => {
  if (typeof state.settings[k] === "string") state.settings[k] = state.settings[k].replace(/Screws and Stuff( Ltd\.?)?/gi, "Screws and Tools");
});
saveState();
const cart = {
  items: [],
  discount: 0,
  discountPct: null, // set when the discount was entered as a percentage
  customerId: "c1",
  bin: "",
  exchange: null // {receiptNo, picks, extras, credit}: a return in progress that pays for the items on this ticket
};

const els = {
  clock: document.getElementById("clock"),
  ticketNo: document.getElementById("ticketNo"),
  cashierName: document.getElementById("cashierName"),
  viewTitle: document.getElementById("viewTitle"),
  viewSubtitle: document.getElementById("viewSubtitle"),
  skuSearch: document.getElementById("skuSearch"),
  categoryFilter: document.getElementById("categoryFilter"),
  categoryPills: document.getElementById("categoryPills"),
  productGrid: document.getElementById("productGrid"),
  cartBody: document.getElementById("cartBody"),
  emptyCart: document.getElementById("emptyCart"),
  subtotalEl: document.getElementById("subtotalEl"),
  vatEl: document.getElementById("vatEl"),
  discountEl: document.getElementById("discountEl"),
  totalEl: document.getElementById("totalEl"),
  discountInput: document.getElementById("discountInput"),
  customerBin: document.getElementById("customerBin"),
  customerPickBtn: document.getElementById("customerPickBtn"),
  inventoryBody: document.getElementById("inventoryBody"),
  salesBody: document.getElementById("salesBody"),
  customersBody: document.getElementById("customersBody"),
  modal: document.getElementById("modal"),
  modalCard: document.getElementById("modalCard"),
  printRoot: document.getElementById("printRoot")
};

let activeCategory = "All";

function categories() {
  return ["All", ...Array.from(new Set(state.products.map((p) => p.category)))];
}

function currentCustomer() {
  return state.customers.find((c) => c.id === cart.customerId) || state.customers[0];
}

function nextTicket() {
  return `FA-${String(state.seq).padStart(5, "0")}`;
}

function listPriceOf(item) {
  if (item.listPrice != null) return Number(item.listPrice);
  const p = state.products.find((x) => x.sku === item.sku);
  return p ? Number(p.price) : Number(item.price);
}

// ---- Customer price levels (set in Accounts > Price levels). The server uses the same formula (a test compares them). ----
function priceLevelOf(cust) {
  return cust && cust.priceLevel ? (state.priceLevels || []).find((l) => l.name === cust.priceLevel) || null : null;
}
function levelPrice(listPrice, cost, level) {
  const list = Number(listPrice) || 0;
  if (!level) return list;
  const pct = Math.min(100, Math.max(0, Number(level.discountPct) || 0));
  let price = Math.round(list * (100 - pct)) / 100;
  if (level.floorAtCost !== false && cost > 0 && cost < list && price < cost) price = Math.round(cost * 100) / 100;
  return price;
}
// A line the cashier has not hand-priced follows the customer's level; a hand-priced line is left alone.
function repriceCartForLevel(prevLevel, nextLevel) {
  cart.items.forEach((i) => {
    const p = state.products.find((x) => x.sku === i.sku);
    if (!p) return;
    const was = levelPrice(p.price, p.cost, prevLevel), now = levelPrice(p.price, p.cost, nextLevel);
    if (Math.abs(Number(i.price) - was) < 0.005) i.price = now;
    i.listPrice = now;
  });
}

// ---- Tax: rates, tax-included prices and per-item tax classes ----
// The till does its tax arithmetic with the same engine as the server (js/tax-engine.js), so a register
// and the server cannot disagree. In server mode the shop's tax settings come from the server (and the
// last ones seen are kept on this computer, so a till that starts while the server is unreachable still
// uses the right rates). Without a server, or before first-run setup, the till's old rule applies: one
// 10% VAT added on top of the price, with zero-rated and exempt items charged nothing.
const TAX_CACHE_KEY = "pos.taxSettings.v1";
function cacheTaxSettings(s) {
  try {
    localStorage.setItem(TAX_CACHE_KEY, JSON.stringify({ setupComplete: Boolean(s.setupComplete), taxes: s.taxes || [], taxClasses: s.taxClasses || [], pricesIncludeTax: Boolean(s.pricesIncludeTax) }));
  } catch (e) { /* storage blocked or full: the till still works from the live settings */ }
}
function cachedTaxSettings() {
  try { return JSON.parse(localStorage.getItem(TAX_CACHE_KEY) || "null"); } catch (e) { return null; }
}
function taxConfig() {
  return window.POSTax.configFromSettings(USE_SERVER ? (serverSettings || cachedTaxSettings()) : null);
}
// The class an item carries. Items made before tax classes existed only have `exempt`.
function productTaxClass(p) {
  return p && (p.taxClass || (p.exempt ? "exempt" : "standard")) || "standard";
}
// Tax fields for a cart line, taken from the item as it is now (a recalled sale or quote may be old).
function taxFieldsFor(sku, fallback) {
  const p = state.products.find((x) => x.sku === sku);
  const cls = p ? productTaxClass(p) : (fallback && (fallback.taxClass || (fallback.exempt ? "exempt" : ""))) || "standard";
  return { taxClass: cls, exempt: cls === "exempt" };
}
// Words for receipts. The old till printed "Bahamas VAT 10%"; a shop that has finished setup prints its own tax names.
function taxNameShort() {
  const c = taxConfig();
  if (c.legacy) return "VAT";
  return c.taxes.map((t) => String(t.name || "").trim()).filter(Boolean).join(" + ") || "Tax";
}
function priceBasisNote() {
  return taxConfig().pricesIncludeTax ? "Prices include tax" : "Prices before tax";
}
// The tax lines under a subtotal. `fmtRow(label, amountText)` builds one row in the caller's layout.
function taxRows(doc, fmtRow, legacyLabel) {
  const cfg = taxConfig();
  if (cfg.legacy) return fmtRow(legacyLabel, "$" + money(doc.vat));
  const groups = window.POSTax.breakdown(doc.items || [], cfg);
  const taxed = groups.filter((g) => g.ratePct > 0);
  const free = groups.filter((g) => g.ratePct === 0);
  const rows = taxed.map((g) => fmtRow(esc(g.label), "$" + money(g.vat)));
  if (!taxed.length) rows.push(fmtRow(esc(window.POSTax.classLabel(cfg, "standard")), "$" + money(doc.vat)));
  free.forEach((g) => rows.push(fmtRow(esc(g.label) + " sales", "$" + money(g.incVat))));
  return rows.join("");
}
// The small line under an item on a receipt or quote.
function lineTaxNote(item, amt) {
  const cls = window.POSTax.lineClass(item);
  if (cls === "exempt") return "VAT exempt";
  if (cls === "zero") return "zero-rated";
  const name = taxNameShort();
  return taxConfig().pricesIncludeTax ? `incl. ${name} $${money(amt.vat)}` : `+ ${name} $${money(amt.vat)}`;
}

function lineAmounts(item) {
  return window.POSTax.lineAmounts(item, taxConfig());
}

// The choices in an item's Tax class box: standard, the shop's own classes, zero-rated, exempt.
function taxClassOptions(current) {
  const cfg = taxConfig();
  const opts = [["standard", `Standard (${window.POSTax.classLabel(cfg, "standard")})`]]
    .concat((cfg.classes || []).map((c) => [c.id, `${c.name} (${c.rate}%)`]))
    .concat([["zero", "Zero-rated (0%)"], ["exempt", "Exempt (no tax)"]]);
  if (!opts.some((o) => o[0] === current)) opts.push([current, `${current} (not defined)`]);
  return opts.map(([v, l]) => `<option value="${esc(v)}"${v === current ? " selected" : ""}>${esc(l)}</option>`).join("");
}

// Cart labels follow the shop's tax setup (the old till said "Bahamas VAT 10%").
function renderTaxLabels() {
  const cfg = taxConfig();
  const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
  if (cfg.legacy) {
    set("subtotalLabel", "Subtotal (ex VAT)"); set("vatLabel", "Bahamas VAT (10%)"); set("taxNote", "Bahamas VAT 10%");
    return;
  }
  const std = window.POSTax.classLabel(cfg, "standard");
  set("subtotalLabel", cfg.pricesIncludeTax ? "Subtotal (before tax)" : "Subtotal (before tax)");
  set("vatLabel", (cfg.classes || []).length ? "Tax" : std);
  set("taxNote", cfg.pricesIncludeTax ? `${std} included in prices` : `${std} added to prices`);
  const rate = document.getElementById("setVat");
  if (rate) rate.value = Math.round(window.POSTax.rateOf(cfg) * 10000) / 100;
}

// Settings > Tax classes (server mode, managers).
function taxClassRowEl(c) {
  const div = document.createElement("div");
  div.className = "toolbar tax-class-row";
  div.innerHTML = `<input class="tc-name" type="text" placeholder="Class name, e.g. Reduced rate" value="${esc(c ? c.name : "")}"><input class="tc-rate" type="number" min="0" max="100" step="0.01" placeholder="Rate %" value="${c ? esc(c.rate) : ""}"><button type="button" class="ghost danger tc-del">Remove</button>`;
  div.querySelector(".tc-del").onclick = () => div.remove();
  return div;
}
function renderTaxClassSettings() {
  const box = document.getElementById("serverTaxSettings");
  if (!box) return;
  box.classList.toggle("hidden", !USE_SERVER);
  if (!USE_SERVER || !serverSettings) return;
  const cfg = window.POSTax.configFromSettings(serverSettings);
  document.getElementById("taxClassIntro").textContent = serverSettings.setupComplete
    ? `Standard rate: ${window.POSTax.classLabel(cfg, "standard")}. Prices ${serverSettings.pricesIncludeTax ? "include" : "are before"} tax. Zero-rated and Exempt are always available.`
    : "Finish the first-run shop setup first. Until then the till uses its old 10% rule.";
  const list = document.getElementById("taxClassList");
  list.innerHTML = "";
  (serverSettings.taxClasses || []).forEach((c) => list.appendChild(taxClassRowEl(c)));
}
async function serverSaveTaxClasses() {
  const classes = [];
  document.querySelectorAll("#taxClassList .tax-class-row").forEach((row) => {
    const name = row.querySelector(".tc-name").value.trim();
    const rate = row.querySelector(".tc-rate").value;
    if (name || rate !== "") classes.push({ name, rate: Number(rate) });
  });
  try {
    const current = (await window.POSApi.getSettings()).settings;
    const keep = new Map((current.taxClasses || []).map((c) => [c.name.toLowerCase(), c.id]));
    const saved = await window.POSApi.saveSettings({ ...current, taxClasses: classes.map((c) => ({ ...c, id: keep.get(c.name.toLowerCase()) })) });
    serverSettings = saved.settings; cacheTaxSettings(serverSettings);
    renderTaxClassSettings(); renderTaxLabels(); renderCart(); renderProducts();
    alert("Tax classes saved to the shop server.");
  } catch (err) {
    alert(`Not saved: ${err && err.message ? err.message : err}`);
  }
}
document.getElementById("addTaxClassBtn").onclick = () => document.getElementById("taxClassList").appendChild(taxClassRowEl());
document.getElementById("saveTaxClassBtn").onclick = serverSaveTaxClasses;

function cartTotals() {
  const lines = cart.items.map(lineAmounts);
  const subtotal = r2(lines.reduce((s, l) => s + l.exVat, 0));
  const vat = r2(lines.reduce((s, l) => s + l.vat, 0));
  if (cart.discountPct != null) cart.discount = r2((subtotal + vat) * Math.min(cart.discountPct, 100) / 100);
  const discount = r2(Math.min(Number(cart.discount) || 0, subtotal + vat));
  const total = r2(Math.max(0, subtotal + vat - discount));
  // An exchange: what the returned items refund is used as credit on this sale, and only the difference is taken.
  const credit = cart.exchange ? r2(Math.min(cart.exchange.credit, total)) : 0;
  return { subtotal, vat, discount, total, credit, due: r2(total - credit) };
}

function tickClock() {
  const now = new Date();
  els.clock.textContent = now.toLocaleString("en-BS", {
    dateStyle: "medium",
    timeStyle: "short"
  });
}

// ---- Store name -> sidebar mark, name, page title and tab icon ----
const BRAND_SKIP_WORDS = new Set(["and", "the", "of", "for", "ltd", "inc", "llc", "co", "limited", "company"]);
function brandInitials(name) {
  const words = String(name || "").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
  if (!words.length) return "POS";
  const main = words.filter((w) => !BRAND_SKIP_WORDS.has(w.toLowerCase()));
  const use = main.length ? main : words;
  if (use.length === 1) return Array.from(use[0]).slice(0, 2).join("").toUpperCase();
  return (Array.from(use[0])[0] + Array.from(use[1])[0]).toUpperCase();
}
function brandIconUrl(initials) {
  const size = initials.length > 2 ? 26 : 38;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="13" fill="#2ca01c"/>`
    + `<text x="32" y="${initials.length > 2 ? 40 : 44}" font-family="Segoe UI,Arial,sans-serif" font-size="${size}" font-weight="700" fill="#fff" text-anchor="middle">${initials}</text></svg>`;
  return "data:image/svg+xml," + encodeURIComponent(svg);
}
function applyBrand() {
  const name = String((state.settings && state.settings.storeName) || "").trim();
  const initials = brandInitials(name);
  const mark = document.querySelector(".brand-mark");
  if (mark) { mark.textContent = initials; mark.classList.toggle("long", initials.length > 2); }
  const label = document.querySelector(".brand strong");
  if (label) label.textContent = name || "Shop POS";
  document.title = (name ? name + " \u2014 " : "") + "Point of Sale";
  const link = document.querySelector('link[rel="icon"]');
  if (link) { link.type = "image/svg+xml"; link.href = brandIconUrl(initials); }
}

function renderSettingsForm() {
  applyBrand();
  const map = {
    setStoreName: "storeName",
    setLegalName: "legalName",
    setAddr1: "addr1",
    setAddr2: "addr2",
    setPhone: "phone",
    setEmail: "email",
    setVatNo: "vatNo",
    setVat: "vatPct",
    setFooter: "footer",
    setRegisterId: "registerId"
  };
  Object.entries(map).forEach(([id, key]) => {
    const el = document.getElementById(id);
    if (el) el.value = state.settings[key];
  });
  els.cashierName.textContent = session ? session.name : "—";
  if (USE_SERVER) {
    document.getElementById("serverOnlySettings").classList.remove("hidden");
    document.getElementById("serverStockSettings").classList.remove("hidden");
    renderTaxClassSettings();
    const cb = document.getElementById("setRequireSignIn");
    if (cb && serverSettings) cb.checked = Boolean(serverSettings.requireSignIn);
    const ov = document.getElementById("setAllowOversell");
    if (ov && serverSettings) ov.checked = serverSettings.stockPolicy === "allow";
    // The recovery code is for the old single-till sign-in; in server mode the manager resets PINs.
    ["recoveryBtn", "recoveryStatus"].forEach((id) => { const el = document.getElementById(id); if (el) el.classList.add("hidden"); });
  }
  renderDrawerSettings();
  renderUsers();
  renderAudit();
}

function renderCategories() {
  const cats = categories();
  if (!cats.includes(activeCategory)) activeCategory = "All";
  els.categoryFilter.innerHTML = cats.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
  els.categoryFilter.value = activeCategory;
  const many = cats.length > 14;
  els.categoryPills.classList.toggle("hidden", many);
  els.categoryPills.innerHTML = many ? "" : cats.map((c) => (
    `<button type="button" class="pill ${c === activeCategory ? "active" : ""}" data-cat="${esc(c)}">${esc(c)}</button>`
  )).join("");
}

function tokensMatch(text, q) {
  const t = String(text).toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => t.includes(w));
}
function productText(p) { return `${p.sku} ${p.barcode || ""} ${p.alt || ""} ${p.name} ${p.desc || ""} ${p.category}`; }
const LIST_LIMIT = 60, TABLE_LIMIT = 200;
function filteredProducts() {
  const q = els.skuSearch.value.trim();
  return state.products.filter((p) => (activeCategory === "All" || p.category === activeCategory) && tokensMatch(productText(p), q));
}

function renderProducts() {
  const all = filteredProducts();
  const html = all.slice(0, LIST_LIMIT).map((p) => `
    <button type="button" class="product-card" data-sku="${esc(p.sku)}">
      <span class="sku">${esc(p.sku)}</span>
      <strong>${esc(p.name)}</strong>
      <span class="price">$${money(p.price)}</span>
      <span class="stock">${p.noTrack ? "" : esc(p.stock) + " on hand"}</span>
    </button>
  `).join("");
  const more = all.length > LIST_LIMIT ? `<p class="more-note">Showing ${LIST_LIMIT} of ${all.length}. Type more of the name or size to narrow it down.</p>` : "";
  const none = USE_SERVER && !state.products.length && !serverCatalogLoaded
    ? `<p class="empty-cart">Loading items from the shop server...</p>`
    : USE_SERVER && !state.products.length
    ? `<p class="empty-cart">This register is connected to ${esc(location.host)} and that computer has no items yet. If you loaded them on the main computer, they went into a different copy of the POS: on the main computer run deploy\\find-data.bat. Otherwise load them there (INSTALL-STORE.bat, choose 1), then press Ctrl+F5 here.</p>`
    : `<p class="empty-cart">No matching items.</p>`;
  els.productGrid.innerHTML = (html || none) + more;
}

function renderCart() {
  renderTaxLabels();
  els.ticketNo.textContent = nextTicket();
  els.emptyCart.classList.toggle("hidden", cart.items.length > 0);
  els.cartBody.innerHTML = cart.items.map((item, idx) => {
    const amt = lineAmounts(item);
    return `<tr>
      <td>
        <strong>${esc(item.name)}</strong><br />
        <span class="sku">${esc(item.sku)}</span>
      </td>
      <td>
        <div class="qty-ctrl">
          <button type="button" data-act="dec" data-idx="${idx}">−</button>
          <input type="number" class="qty-input" data-act="qtyin" data-idx="${idx}" value="${esc(item.qty)}" min="0" step="any" inputmode="decimal" title="Type a quantity, decimals allowed (for example 1.5)">${item.unit ? `<span class="qty-unit">${esc(item.unit)}</span>` : ""}
          <button type="button" data-act="inc" data-idx="${idx}">+</button>
        </div>
      </td>
      <td><button type="button" class="link-btn" data-act="price" data-idx="${idx}" title="Change the price on this sale">$${money(item.price)}</button>${Math.abs(item.price - listPriceOf(item)) > 0.004 ? `<br /><span class="sku">was $${money(listPriceOf(item))}</span>` : ""}</td>
      <td>$${money(amt.vat)}</td>
      <td>$${money(amt.incVat)}</td>
      <td><button type="button" class="link-btn" data-act="del" data-idx="${idx}">Remove</button></td>
    </tr>`;
  }).join("");
  const t = cartTotals();
  els.subtotalEl.textContent = `$${money(t.subtotal)}`;
  els.vatEl.textContent = `$${money(t.vat)}`;
  els.discountEl.textContent = t.discount ? `−$${money(t.discount)}` : "$0.00";
  els.totalEl.textContent = `$${money(t.total)}`;
  const xb = document.getElementById("exchangeBar");
  if (xb) {
    if (cart.exchange) {
      const left = r2(cart.exchange.credit - t.total);
      xb.classList.remove("hidden");
      xb.innerHTML = `<strong>Exchange for ${esc(cart.exchange.receiptNo)}</strong>: credit $${money(cart.exchange.credit)} for the items coming back. ${t.total <= 0 ? "Add the items the customer is taking." : left > 0.004 ? `Customer gets $${money(left)} back.` : `Customer pays <strong>$${money(t.due)}</strong>.`} <button type="button" class="link-btn danger" id="exCancel">Cancel exchange</button>`;
    } else { xb.classList.add("hidden"); xb.innerHTML = ""; }
  }
  const cust = currentCustomer();
  els.customerPickBtn.textContent = (cust?.name || "Walk-in customer") + (cust && cust.id !== "c1" ? customerTag(cust) : "");
}

// " · Contractor · owes $22.00" or " · credit $5.00" after a customer's name.
function customerTag(c) {
  const bits = [];
  if (c.priceLevel) bits.push(c.priceLevel);
  const bal = c.account ? Number(c.account.balance) || 0 : 0;
  if (bal > 0.004) bits.push(`owes $${money(bal)}`);
  else if (bal < -0.004) bits.push(`credit $${money(-bal)}`);
  return bits.length ? " · " + bits.join(" · ") : "";
}

function renderInventory() {
  const q = document.getElementById("invSearch").value.trim();
  const all = state.products.filter((p) => tokensMatch(productText(p), q));
  const rows = all.slice(0, TABLE_LIMIT);
  const stCount = state.products.filter((p) => ST_RE.test(String(p.sku).trim())).length;
  const cnt = document.getElementById("invCount");
  if (cnt) cnt.textContent = `${state.products.length.toLocaleString()} items in total${q ? `, ${all.length.toLocaleString()} match your search` : ""}${stCount ? `. ${stCount.toLocaleString()} have an ST- item number (see Clean up ST- duplicates).` : "."}`;
  document.getElementById("inventoryBody").innerHTML = rows.map((p) => `
    <tr>
      <td>${esc(p.sku)}</td>
      <td>${esc(p.barcode)}</td>
      <td>${esc(p.name)}</td>
      <td>${esc(p.category)}</td>
      <td class="${!p.noTrack && p.stock <= 5 ? "low" : ""}">${p.noTrack ? "not tracked" : esc(p.stock)}</td>
      <td>$${money(p.cost)}</td>
      <td>$${money(p.price)}</td>
      <td><button type="button" class="link-btn" data-edit-sku="${esc(p.sku)}">Edit</button> <button type="button" class="link-btn" data-recv="${esc(p.sku)}">Receive</button></td>
    </tr>
  `).join("") + (all.length > TABLE_LIMIT ? `<tr><td colspan="8" class="more-note">Showing ${TABLE_LIMIT} of ${all.length} items. Search to narrow.</td></tr>` : "");
}

function renderSales() {
  const q = document.getElementById("salesSearch").value.trim().toLowerCase();
  const preset = document.getElementById("salesPreset").value;
  let range = null;
  if (preset === "custom") range = [document.getElementById("salesFrom").value || "0000-00-00", document.getElementById("salesTo").value || "9999-99-99"];
  else if (preset !== "all") range = presetRange(preset);
  const rows = [...state.sales].reverse().filter((s) => {
    if (range) {
      const day = new Date(s.at).toLocaleDateString("en-CA");
      if (day < range[0] || day > range[1]) return false;
    }
    const words = q.split(/\s+/).filter(Boolean);
    const hay = `${s.receiptNo} ${s.cashier} ${s.bin} ${s.customerName} ${s.heldName || ""} ${s.tender} ${s.items.map((i) => `${i.sku} ${i.name}`).join(" ")}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  const live = rows.filter((s) => !s.voided);
  document.getElementById("salesSummary").textContent = `${rows.length} sale(s) · $${money(r2(live.reduce((n, s) => n + s.total, 0)))} total (voids not counted)`;
  document.getElementById("salesBody").innerHTML = rows.map((s) => `
    <tr class="${s.voided ? "void-row" : ""}">
      <td>${esc(s.receiptNo)}</td>
      <td>${new Date(s.at).toLocaleString("en-BS")}</td>
      <td>${esc(s.customerName)}${s.heldName && s.heldName !== s.customerName ? ` <span class="sku">(held as ${esc(s.heldName)})</span>` : ""}<br /><span class="sku">BIN ${esc(s.bin || "—")}</span></td>
      <td>${s.items.reduce((n, i) => n + i.qty, 0)}</td>
      <td>$${money(s.vat)}</td>
      <td>$${money(s.total)}</td>
      <td>${esc(s.tender === "Split" ? describePay(s) : s.tender)}${s.voided ? " <strong>VOID</strong>" : ""}${s.returns?.length ? " <strong>RET</strong>" : ""}</td>
      <td><button type="button" class="link-btn" data-reprint="${esc(s.receiptNo)}">Reprint</button>${isManager() && !s.voided ? ` <button type="button" class="link-btn" data-return="${esc(s.receiptNo)}">Return</button> <button type="button" class="link-btn danger" data-void="${esc(s.receiptNo)}">Void</button>` : ""}</td>
    </tr>
  `).join("") || `<tr><td colspan="8">${state.sales.length ? "No sales match." : "No sales yet."}</td></tr>`;
}

function customerBalanceCell(c) {
  const bal = c.account ? Number(c.account.balance) || 0 : 0;
  if (bal > 0.004) return `<strong class="warn-text">$${money(bal)}</strong>`;
  if (bal < -0.004) return `credit $${money(-bal)}`;
  return c.account && c.account.enabled ? "$0.00" : "";
}

function renderCustomers() {
  const q = document.getElementById("custSearch").value.trim().toLowerCase();
  const rows = state.customers.filter((c) => `${c.name} ${c.phone} ${c.bin}`.toLowerCase().includes(q));
  document.getElementById("customersBody").innerHTML = rows.map((c) => `
    <tr>
      <td>${esc(c.name)}</td>
      <td>${esc(c.phone || "—")}</td>
      <td>${esc(c.bin || "—")}</td>
      <td>${esc(c.notes || "")}</td>
      <td>${esc(c.priceLevel || "")}</td>
      <td class="num">${customerBalanceCell(c)}</td>
      <td>
        ${USE_SERVER && c.id !== "c1" ? `<button type="button" class="link-btn" data-acct-cust="${esc(c.id)}">Account</button>` : ""}
        <button type="button" class="link-btn" data-use-cust="${esc(c.id)}">Use</button>
        <button type="button" class="link-btn" data-edit-cust="${esc(c.id)}">Edit</button>
      </td>
    </tr>
  `).join("");
}

function addToCart(product, qty = 1) {
  const existing = cart.items.find((i) => i.sku === product.sku);
  const nextQty = (existing ? existing.qty : 0) + qty;
  if (existing) existing.qty = nextQty;
  else cart.items.push({ sku: product.sku, name: product.name, price: levelPrice(product.price, product.cost, priceLevelOf(currentCustomer())), listPrice: levelPrice(product.price, product.cost, priceLevelOf(currentCustomer())), qty, ...taxFieldsFor(product.sku, product), unit: product.unit || "", desc: product.desc || "", cost: product.cost || 0, cat: product.category });
  renderCart();
}

function findProduct(query) {
  const raw = query.trim();
  const q = raw.toLowerCase();
  if (!q) return null;
  return state.products.find((p) =>
    p.sku.toLowerCase() === q || p.barcode === raw || (/^\d{8,}$/.test(raw) && p.barcode && p.barcode.replace(/^0+/, "") === raw.replace(/^0+/, "")) || p.name.toLowerCase() === q ||
    (p.alt || "").toLowerCase().split("|").map((x) => x.trim()).includes(q)
  );
}

function switchView(name) {
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${name}`));
  document.querySelectorAll(".nav-btn").forEach((b) => b.classList.toggle("active", b.dataset.view === name));
  const titles = {
    register: ["Sales Register", "Ring up hardware, plumbing, electrical, and lumber"],
    inventory: ["Inventory", "SKUs, on-hand quantities, cost, and selling price"],
    sales: ["Sales History", "Completed receipts with VAT and tender"],
    customers: ["Customers", "Names, phones, balances, and Bahamas Identification Numbers"],
    accounts: ["Customer Accounts", "Who owes what, payments, and customer price levels"],
    settings: ["Settings", "Store identity, staff, and backups"],
    quotes: ["Quotes", "Price quotes for customers"],
    layaway: ["Layaway", "Items held for customers paying over time"],
    stock: ["Stock", "Count shelves, receive deliveries, see what is low"],
    drawer: ["Cash Drawer", "Open, count and close the drawer"],
    reports: ["End of Day Report", "Sales, VAT, and cash totals for a day"],
    accounting: ["Accounting", "VAT return worksheet, supplier bills, and profit"],
    labels: ["Barcode Labels", "Print shelf labels with scannable barcodes"]
  };
  const [title, sub] = titles[name];
  els.viewTitle.textContent = title;
  els.viewSubtitle.textContent = sub;
  if (name === "inventory") renderInventory();
  if (name === "sales") { if (USE_SERVER) refreshSales().catch(() => {}); renderSales(); }
  if (name === "customers") { if (USE_SERVER) refreshCatalog().catch(() => {}); renderCustomers(); }
  if (name === "accounts" && window.PosCustomerAccounts) window.PosCustomerAccounts.showAccounts();
  if (name === "settings") renderSettingsForm();
  if (name === "quotes") { if (USE_SERVER) refreshQuotes().catch(() => {}); renderQuotes(); }
  if (name === "stock" && USE_SERVER) { refreshStock().then(renderStock).catch(() => {}); }
  if (name === "drawer") { if (USE_SERVER) refreshShifts().then(renderDrawer).catch(() => {}); renderDrawer(); }
  if (name === "stock") renderStock();
  if (name === "layaway") { if (USE_SERVER) refreshSales().catch(() => {}); renderLayaway(); }
  if (name === "reports") { if (USE_SERVER) refreshSales().catch(() => {}); renderReportsView(); }
  if (name === "labels") renderLabels();
  if (name === "accounting" && window.PosAccounting) window.PosAccounting.show();
}

function closeModal() {
  els.modal.classList.add("hidden");
  els.modalCard.innerHTML = "";
}

function openModal(html) {
  els.modalCard.innerHTML = html;
  els.modal.classList.remove("hidden");
}

function nextSku() {
  let max = 0;
  state.products.forEach((x) => { const t = String(x.sku).trim(); if (/^\d+$/.test(t)) max = Math.max(max, Number(t)); });
  return String(max + 1);
}

// ---- Sell by length / weight, in bulk (rope, pipe, wire, tubing...) ----
function openMeasureTool() {
  openModal(`
    <h3>Sell by length / weight (in bulk)</h3>
    <p class="hint">Tick the items that are sold by the foot, yard, metre, pound or gallon, pick the unit, and press Apply. The price on these items is then treated as the price per unit.</p>
    <div class="stack-form">
      <label>Category<input id="mtCat" list="mtCatList" placeholder="All categories" autocomplete="off"></label>
      <datalist id="mtCatList">${categories().filter((c) => c !== "All").sort((a, b) => a.localeCompare(b)).map((c) => `<option value="${esc(c)}"></option>`).join("")}</datalist>
      <label>Name contains<input id="mtText" placeholder="e.g. rope, pipe, wire, tubing" autocomplete="off"></label>
      <label>Sold by (leave blank to switch back to whole items)<input id="mtUnit" list="unitList2" value="ft" maxlength="8" autocomplete="off"></label>
      <datalist id="unitList2"><option value="ft"></option><option value="yd"></option><option value="m"></option><option value="lb"></option><option value="gal"></option></datalist>
      <div class="table-wrap" style="max-height:280px;overflow:auto"><table class="data-table"><tbody id="mtBody"></tbody></table></div>
      <p class="hint" id="mtCount"></p>
      <div class="modal-actions">
        <button type="button" class="ghost" id="mtAll">Tick all shown</button>
        <button type="button" class="ghost" id="modalCancel">Close</button>
        <button type="button" class="primary" id="mtApply">Apply to ticked items</button>
      </div>
    </div>
  `);
  const body = document.getElementById("mtBody");
  const draw = () => {
    const cat = document.getElementById("mtCat").value.trim().toLowerCase();
    const txt = document.getElementById("mtText").value.trim().toLowerCase();
    const rows = state.products.filter((p) => (!cat || String(p.category).toLowerCase() === cat) && (!txt || (p.name + " " + p.sku).toLowerCase().includes(txt)));
    document.getElementById("mtCount").textContent = rows.length > 200 ? `Showing the first 200 of ${rows.length}. Narrow it down with the filters.` : `${rows.length} item(s) shown.`;
    body.innerHTML = rows.slice(0, 200).map((p) => `<tr><td><input type="checkbox" data-sku="${esc(p.sku)}"></td><td>${esc(p.name)}<br><span class="sku">${esc(p.sku)} · ${esc(p.category)}</span></td><td>$${money(p.price)}</td><td>${p.unit ? "per " + esc(p.unit) : "each"}</td></tr>`).join("");
  };
  document.getElementById("mtCat").oninput = draw;
  document.getElementById("mtText").oninput = draw;
  document.getElementById("modalCancel").onclick = closeModal;
  document.getElementById("mtAll").onclick = () => body.querySelectorAll("input[type=checkbox]").forEach((c) => { c.checked = true; });
  document.getElementById("mtApply").onclick = async () => {
    const u = document.getElementById("mtUnit").value.trim().slice(0, 8);
    const skus = new Set([...body.querySelectorAll("input[type=checkbox]:checked")].map((c) => c.dataset.sku));
    if (!skus.size) return alert("Tick at least one item first.");
    const label = u ? "by the " + u : "as whole items";
    if (USE_SERVER) {
      // Server mode: each item is saved through the server (version-checked, written to the audit log).
      const btn = document.getElementById("mtApply");
      btn.disabled = true;
      let done = 0; const failed = [];
      for (const sku of skus) {
        const p = state.products.find((x) => String(x.sku) === sku);
        if (!p) continue;
        try {
          const saved = await window.POSApi.updateProduct(p.sku, { ...p, unit: u, exempt: Boolean(p.exempt) }, p.version);
          const i = state.products.findIndex((x) => x.sku === saved.sku);
          if (i >= 0) state.products[i] = saved;
          done++;
        } catch (err) { failed.push(`${p.sku}: ${err && err.message ? err.message : err}`); }
      }
      closeModal(); renderCategories(); renderProducts(); renderInventory();
      if (failed.length) { try { await refreshCatalog(); renderCategories(); renderProducts(); renderInventory(); } catch (e) { /* shown below */ } }
      alert(`${done} item(s) now sold ${label}.` + (failed.length ? `\n\n${failed.length} item(s) were NOT changed (someone else may have edited them, or you may not have permission):\n${failed.slice(0, 5).join("\n")}${failed.length > 5 ? "\n..." : ""}` : ""));
      return;
    }
    state.products.forEach((p) => { if (skus.has(String(p.sku))) { if (u) p.unit = u; else delete p.unit; } });
    audit("sold-by changed", `${skus.size} item(s) set to ${u || "each"}`);
    saveState(); closeModal(); renderCategories(); renderProducts(); renderInventory();
    alert(`${skus.size} item(s) now sold ${label}.`);
  };
  draw();
}
document.getElementById("measureToolBtn").onclick = openMeasureTool;

function productForm(product) {
  const p = product || { sku: nextSku(), barcode: "", name: "", category: "Hardware", stock: 0, cost: 0, price: 0, alt: "", noTrack: false };
  openModal(`
    <h3>${product ? "Edit Item" : "New Item"}</h3>
    <form class="stack-form" id="productForm">
      <label>SKU / item number${product ? "" : " (the next free number; change it if you need to)"}<input name="sku" value="${esc(p.sku)}" ${product ? "readonly" : ""} required></label>
      <label>Barcode<input name="barcode" value="${esc(p.barcode)}"></label>
      <label>Alternate lookup codes (separate with |)<input name="alt" value="${esc(p.alt || "")}"></label>
      <label>Name<input name="name" value="${esc(p.name)}" required></label>
      <label>Description (searchable, printed on quotes)<input name="desc" value="${esc(p.desc || "")}"></label>
      <label>Category (type a new one or pick an existing one)<input name="category" list="catList" value="${esc(p.category)}" autocomplete="off" required></label>
      <datalist id="catList">${categories().filter((c) => c !== "All").sort((x, y) => x.localeCompare(y)).map((c) => `<option value="${esc(c)}"></option>`).join("")}</datalist>
      <label class="inline"><input name="track" type="checkbox" ${p.noTrack ? "" : "checked"}> Track stock for this item</label>
      <label>Sold by (leave blank for each; or ft, lb, m, gal)<input name="unit" list="unitList" value="${esc(p.unit || "")}" maxlength="8" placeholder="blank = each" autocomplete="off"></label>
      <datalist id="unitList"><option value="ft"></option><option value="yd"></option><option value="m"></option><option value="lb"></option><option value="gal"></option></datalist>
      <label>On hand<input name="stock" type="number" min="0" step="any" value="${esc(p.stock)}" required></label>
      <label>Cost<input name="cost" type="number" min="0" step="0.01" value="${esc(p.cost)}" required></label>
      <label>Tax class<select name="taxClass">${taxClassOptions(productTaxClass(p))}</select></label>
      <label>${taxConfig().legacy ? "Price (ex VAT)" : (taxConfig().pricesIncludeTax ? "Price (includes tax)" : "Price (before tax)")}<input name="price" type="number" min="0" step="0.01" value="${esc(p.price)}" required></label>
      <div class="modal-actions">
        ${product ? '<button type="button" class="ghost danger" id="modalDelete">Delete</button>' : ""}
        <button type="button" class="ghost" id="modalCancel">Cancel</button>
        <button class="primary" type="submit">Save</button>
      </div>
    </form>
  `);
  document.getElementById("modalCancel").onclick = closeModal;
  const delBtn = document.getElementById("modalDelete");
  if (delBtn) delBtn.onclick = () => {
    if (USE_SERVER) { serverRemoveProduct(p); return; }
    if (!confirm(`Delete ${p.name}? Past receipts are not affected.`)) return;
    state.products = state.products.filter((x) => x.sku !== p.sku);
    audit("item deleted", `${p.sku} ${p.name}`);
    saveState(); closeModal(); renderCategories(); renderProducts(); renderInventory();
  };
  document.getElementById("productForm").onsubmit = (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const next = {
      sku: String(fd.get("sku")).trim(),
      barcode: String(fd.get("barcode")).trim(),
      name: String(fd.get("name")).trim(),
      category: String(fd.get("category")).trim(),
      stock: Number(fd.get("stock")),
      unit: String(fd.get("unit") || "").trim(),
      desc: String(fd.get("desc") || "").trim(),
      cost: Number(fd.get("cost")),
      price: Number(fd.get("price")),
      alt: String(fd.get("alt") || "").trim(),
      noTrack: !fd.get("track"),
      taxClass: String(fd.get("taxClass") || "standard"),
      exempt: String(fd.get("taxClass")) === "exempt"
    };
    const idx = state.products.findIndex((x) => x.sku === next.sku);
    if (!product && idx >= 0) { alert(`SKU ${next.sku} already exists. Use Edit on that item instead.`); return; }
    if (!product && next.barcode && state.products.some((x) => x.barcode === next.barcode)) { alert("That barcode is already used by another item."); return; }
    if (USE_SERVER) { serverSaveProduct(next, product); return; }
    if (idx >= 0) {
      const o = state.products[idx];
      const ch = ["price", "cost", "stock", "name"].filter((k) => o[k] !== next[k]).map((k) => `${k} ${o[k]} -> ${next[k]}`);
      if (ch.length) audit("item edited", `${next.sku}: ${ch.join(", ")}`);
      state.products[idx] = next;
    } else {
      state.products.push(next);
      audit("item added", `${next.sku} ${next.name}`);
    }
    saveState();
    closeModal();
    renderCategories();
    renderProducts();
    renderInventory();
  };
}

function customerForm(customer, assignToSale = false) {
  const c = customer || { id: `c${Date.now()}`, name: "", phone: "", bin: "", notes: "" };
  openModal(`
    <h3>${customer ? "Edit Customer" : "New Customer"}</h3>
    <form class="stack-form" id="custForm">
      <label>Name<input name="name" value="${esc(c.name)}" required></label>
      <label>Phone<input name="phone" value="${esc(c.phone || "")}"></label>
      <label>BIN (10 digits)<input name="bin" value="${esc(c.bin || "")}" maxlength="10" inputmode="numeric"></label>
      <label>Notes<input name="notes" value="${esc(c.notes || "")}"></label>
      <div class="modal-actions">
        <button type="button" class="ghost" id="modalCancel">Cancel</button>
        <button class="primary" type="submit">Save</button>
      </div>
    </form>
  `);
  document.getElementById("modalCancel").onclick = closeModal;
  document.getElementById("custForm").onsubmit = (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const bin = String(fd.get("bin") || "").replace(/\D/g, "");
    if (bin && bin.length !== 10) {
      alert("BIN must be exactly 10 digits.");
      return;
    }
    const next = {
      id: c.id,
      name: String(fd.get("name")).trim(),
      phone: String(fd.get("phone")).trim(),
      bin,
      notes: String(fd.get("notes")).trim()
    };
    if (USE_SERVER) { serverSaveCustomer(next, customer, assignToSale); return; }
    const idx = state.customers.findIndex((x) => x.id === next.id);
    if (idx >= 0) state.customers[idx] = next;
    else state.customers.push(next);
    saveState();
    closeModal();
    renderCustomers();
    if (assignToSale) assignCustomerToSale(next);
  };
}

function assignCustomerToSale(c) {
  const prevLevel = priceLevelOf(currentCustomer());
  cart.customerId = c.id;
  repriceCartForLevel(prevLevel, priceLevelOf(c));
  cart.bin = c.bin || cart.bin;
  els.customerBin.value = cart.bin;
  renderCart();
}

function pickCustomer() {
  openModal(`
    <h3>Assign Customer</h3>
    <div class="stack-form">
      <button type="button" class="primary" id="pickNewCust">+ New customer</button>
      <input id="pickCustSearch" type="text" placeholder="Search name, phone or tax ID" autocomplete="off">
      <div id="pickCustList" style="display:flex;flex-direction:column;gap:6px;max-height:320px;overflow:auto"></div>
      <p class="hint" id="pickCustCount"></p>
    </div>
    <div class="modal-actions">
      <button type="button" class="ghost" id="modalCancel">Close</button>
    </div>
  `);
  document.getElementById("modalCancel").onclick = closeModal;
  const list = document.getElementById("pickCustList");
  const draw = () => {
    const q = document.getElementById("pickCustSearch").value.trim().toLowerCase();
    const rows = state.customers.filter((c) => !q || c.id === "c1" || `${c.name} ${c.phone || ""} ${c.bin || ""}`.toLowerCase().includes(q));
    list.innerHTML = rows.slice(0, 60).map((c) => `<button type="button" class="ghost" data-pick="${esc(c.id)}">${esc(c.name)}${c.phone ? " · " + esc(c.phone) : ""} — BIN ${esc(c.bin || "not on file")}${c.id !== "c1" ? esc(customerTag(c)) : ""}</button>`).join("");
    document.getElementById("pickCustCount").textContent = rows.length > 60 ? `Showing 60 of ${rows.length}. Type more to narrow it down.` : (q && rows.length <= 1 ? "No match. Use + New customer to add one." : "");
  };
  list.onclick = (e) => {
    const btn = e.target.closest("[data-pick]");
    if (!btn) return;
    closeModal();
    assignCustomerToSale(state.customers.find((c) => c.id === btn.dataset.pick) || { id: btn.dataset.pick });
  };
  document.getElementById("pickCustSearch").oninput = draw;
  document.getElementById("pickNewCust").onclick = () => customerForm(null, true);
  draw();
  document.getElementById("pickCustSearch").focus();
}

function receiptHTML(sale) {
  const binDisplay = sale.bin && sale.bin.length === 10
    ? sale.bin
    : "__________";
  const shop = Object.assign({}, sale.store, {
    storeName: state.settings.storeName,
    legalName: state.settings.legalName,
    addr1: state.settings.addr1,
    addr2: state.settings.addr2,
    phone: state.settings.phone,
    footer: state.settings.footer
  });
  const itemRows = sale.items.map((item) => {
    const amt = lineAmounts(item);
    return `<div class="row"><span>${esc(item.qty)}${item.unit ? " " + esc(item.unit) : ""} x ${esc(item.name)}</span><span>$${money(amt.incVat)}</span></div>
      <div class="tiny">${esc(item.sku)} @ $${money(item.price)} ${lineTaxNote(item, amt)}</div>`;
  }).join("");
  return `<article class="receipt">
    <div class="center store">${esc(shop.storeName)}</div>
    <div class="center">${esc(shop.legalName)}</div>
    <div class="center">${shop.addr1}</div>
    <div class="center">${shop.addr2}</div>
    <div class="center">${esc(shop.phone)}</div>
    ${shop.email ? `<div class="center tiny">${esc(shop.email)}</div>` : ""}
    ${shop.vatNo ? `<div class="center tiny">VAT Reg. No. ${esc(shop.vatNo)}</div>` : ""}
    <hr class="dash" />
    <div class="center bold">SALES RECEIPT</div>
    ${sale.voided ? `<div class="center bold">*** VOIDED / REFUNDED ***</div>` : ""}
    <div class="row"><span>Receipt</span><span>${esc(sale.receiptNo)}</span></div>
    ${sale.offline ? `<div class="tiny center">Recorded while the till was offline</div>` : ""}
    <div class="row"><span>Register</span><span>${esc(sale.store.registerId)}</span></div>
    <div class="row"><span>Cashier</span><span>${esc(sale.cashier)}</span></div>
    <div class="row"><span>Date</span><span>${new Date(sale.at).toLocaleString("en-BS")}</span></div>
    <div class="row"><span>Customer</span><span>${esc(sale.customerName)}</span></div>
    <hr class="dash" />
    ${itemRows}
    <hr class="dash" />
    <div class="row"><span>${taxConfig().legacy ? "Subtotal ex VAT" : "Subtotal before tax"}</span><span>$${money(sale.subtotal)}</span></div>
    ${taxRows(sale, (a, b) => `<div class="row"><span>${a}</span><span>${b}</span></div>`, "Bahamas VAT 10%")}
    ${sale.discount ? `<div class="row"><span>Discount</span><span>-$${money(sale.discount)}</span></div><div class="row tiny"><span>VAT included after discount</span><span>$${money(netVat(sale))}</span></div>` : ""}
    <div class="row bold"><span>TOTAL BSD</span><span>$${money(sale.total)}</span></div>
    ${payRowsHTML(sale)}
    ${sale.exchangeFrom ? `<div class="tiny">Exchange. Items returned from ${esc(sale.exchangeFrom)}: ${(sale.exchangeLines || []).map((l) => esc(l.qty + " x " + l.name)).join(", ")}.${sale.exchangeRefundBack ? ` $${money(sale.exchangeRefundBack)} refunded to the customer.` : ""}</div>` : ""}
    <div class="bin-box">
      <div class="bin-label">Bahamas Identification Number (BIN)</div>
      <div class="bin-value">${binDisplay}</div>
      <div class="tiny">10-digit BIN placeholder — enter customer BIN at checkout</div>
    </div>
    <div class="center tiny">${taxConfig().legacy ? "Item prices shown ex VAT. 10% VAT included in line totals." : (taxConfig().pricesIncludeTax ? "Item prices include tax." : "Item prices shown before tax. Tax is included in line totals.")}</div>
    <div class="center">${esc(shop.footer)}</div>
    <div class="center tiny">3-inch thermal copy</div>
  </article>`;
}

function printSale(sale) {
  els.printRoot.innerHTML = receiptHTML(sale);
  window.print();
}

function resetCart() {
  cart.quoteNo = null;
  cart.holdName = "";
  cart.items = [];
  cart.discount = 0;
  cart.discountPct = null;
  cart.customerId = "c1";
  cart.bin = "";
  cart.exchange = null;
  els.discountInput.value = "";
  setDiscountMode("$"); markDiscountChips();
  els.customerBin.value = "";
}

let printReceiptPref = true;

// ---------- Cash drawer (opened by a pulse sent to the receipt printer) ----------
const DRAWER_PULSE = new Uint8Array([0x1b, 0x70, 0x00, 0x19, 0xfa]); // ESC p 0 25 250
async function sendDrawerPulse() {
  const type = state.settings.drawerType;
  if (type === "serial") {
    if (!navigator.serial) throw new Error("This browser has no Web Serial. Use Chrome or Edge.");
    const port = (await navigator.serial.getPorts())[0];
    if (!port) throw new Error("No drawer port is connected. Go to Settings > Cash drawer.");
    await port.open({ baudRate: 9600 });
    try { const w = port.writable.getWriter(); await w.write(DRAWER_PULSE); w.releaseLock(); }
    finally { await port.close().catch(() => {}); }
  } else if (type === "usb") {
    if (!navigator.usb) throw new Error("This browser has no WebUSB. Use Chrome or Edge.");
    const dev = (await navigator.usb.getDevices())[0];
    if (!dev) throw new Error("No USB printer is connected. Go to Settings > Cash drawer.");
    await dev.open();
    let iface = null, ep = null;
    try {
      if (dev.configuration === null) await dev.selectConfiguration(1);
      for (const i of dev.configuration.interfaces) {
        for (const a of i.alternates) {
          const e = a.endpoints.find((x) => x.direction === "out" && x.type === "bulk");
          if (e) { iface = i.interfaceNumber; ep = e.endpointNumber; break; }
        }
        if (ep !== null) break;
      }
      if (ep === null) throw new Error("Could not find the printer's output channel. Windows may be holding the printer; try the printer's own drawer setting instead.");
      await dev.claimInterface(iface);
      await dev.transferOut(ep, DRAWER_PULSE);
      await dev.releaseInterface(iface);
    } finally { await dev.close().catch(() => {}); }
  } else if (type === "helper") {
    // A small program on this PC (drawer-helper.ps1, started by Start POS.bat) sends the signal to the printer.
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    const notRunning = new Error("The drawer helper is not running. Close the POS and start it again with Start POS.bat. If that does not fix it, see DRAWER-HELPER-SETUP.txt.");
    let r;
    try { r = await fetch("http://127.0.0.1:9101/open", { method: "POST", signal: ctl.signal }); }
    catch (e) {
      // The browser may block reading the reply even though the helper is running.
      // A no-cors request still reaches the helper; it only fails if nothing is listening.
      try { await fetch("http://127.0.0.1:9101/open", { method: "POST", mode: "no-cors" }); return; }
      catch (e2) { throw notRunning; }
    }
    finally { clearTimeout(timer); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || "The drawer helper could not open the drawer.");
  } else if (type === "driver") {
    // The printer driver's own "open drawer" setting fires on any print job, so print a tiny slip.
    els.printRoot.innerHTML = `<article class="receipt"><div class="center tiny">DRAWER OPENED ${esc(new Date().toLocaleString())}</div></article>`;
    window.print();
  } else {
    throw new Error("The cash drawer is not set up. Go to Settings > Cash drawer.");
  }
}
async function openDrawer(loud) {
  if (!state.settings.drawerType) { if (loud) alert("The cash drawer is not set up. Go to Settings > Cash drawer."); return false; }
  try { await sendDrawerPulse(); return true; }
  catch (err) {
    console.warn("Drawer", err);
    const denied = /access denied|denied|claim|busy|in use/i.test(String(err && (err.message || err.name)));
    if (loud) alert(denied && state.settings.drawerType === "usb"
      ? "Windows is using this printer, so the browser cannot open the drawer directly.\n\nGo to Settings > Cash drawer and press \"Use printer driver\" instead, and turn on \"open drawer\" in the printer's Windows driver settings."
      : "Could not open the drawer: " + err.message);
    return false;
  }
}

function payReference() {
  const el = document.getElementById("payRef");
  return el ? String(el.value || "").trim() : "";
}

function completeSale(tender, tendered, cardAmount = 0) {
  if (!currentShift()) { closeModal(); switchView("drawer"); return alert("Open the cash drawer first, then take the payment again."); }
  const tAll = cartTotals();
  const t = { ...tAll, total: tAll.due }; // the amount to take, after any exchange credit
  if (!session) return alert("Please sign in first.");
  if (t.discount > discountCap() + 0.005) return alert("That discount needs a manager.");
  if (!cart.items.length) {
    alert("Add items before charging.");
    return;
  }
  const bin = String(els.customerBin.value || "").replace(/\D/g, "");
  if (bin && bin.length !== 10) {
    alert("BIN must be 10 digits, or leave it blank to print the placeholder.");
    return;
  }
  const paid = Number(tendered);
  let payments;
  if (cart.exchange && !USE_SERVER) return alert("Exchanges need the shop server.");
  if (cart.exchange && tender === "Account") return alert("Exchanges can't be charged to an account.");
  if (cart.exchange && t.total < 0.005) {
    tender = "Exchange credit";
    payments = [];
  } else if (tender === "Split") {
    const card = r2(cardAmount);
    if (!(card > 0 && card < t.total)) return alert("For a split, the card amount must be more than $0 and less than the total.");
    const cashDue = r2(t.total - card);
    if (!(paid >= cashDue)) return alert("Cash tendered is less than the cash due.");
    payments = [{ method: "Card", amount: card }, { method: "Cash", amount: cashDue, tendered: r2(paid), change: r2(paid - cashDue) }];
  } else if (tender === "Cash") {
    if (!(paid >= t.total)) return alert("Cash tendered is less than the amount due.");
    payments = [{ method: "Cash", amount: t.total, tendered: r2(paid), change: r2(paid - t.total) }];
  } else if (tender === "Account") {
    if (!USE_SERVER) return alert("Charge accounts need the shop server.");
    if (cart.customerId === "c1") return alert("Choose the customer first. Walk-in customers cannot charge to an account.");
    payments = [{ method: "Account", amount: t.total }];
  } else if (tender === "Cheque" || tender === "Transfer") {
    if (!USE_SERVER) return alert("Cheque and transfer payments need the shop server.");
    if (!payReference()) return alert(tender === "Cheque" ? "Enter the cheque number." : "Enter the transfer reference.");
    payments = [{ method: tender, amount: t.total, reference: payReference() }];
  } else {
    payments = [{ method: "Card", amount: t.total }];
  }
  if (USE_SERVER) { serverCompleteSale(tender, tendered, cardAmount, tAll, bin); return; }
  const sale = {
    receiptNo: nextTicket(),
    at: new Date().toISOString(),
    cashier: session ? session.name : "Counter",
    customerName: currentCustomer().name,
    heldName: cart.holdName || "",
    customerId: cart.customerId,
    bin,
    items: cart.items.map((i) => ({ ...i })),
    subtotal: t.subtotal,
    vat: t.vat,
    discount: t.discount,
    total: t.total,
    tender,
    payments,
    tendered: r2(payments.reduce((a, p) => a + (p.tendered ?? p.amount), 0)),
    change: r2(payments.reduce((a, p) => a + (p.change || 0), 0)),
    store: { ...state.settings }
  };
  sale.items.forEach((line) => {
    const p = state.products.find((x) => x.sku === line.sku);
    if (p && !p.noTrack) p.stock = r3(Math.max(0, p.stock - line.qty));
  });
  if (cart.quoteNo) {
    sale.quoteNo = cart.quoteNo;
    const qq = state.quotes.find((x) => x.no === cart.quoteNo);
    if (qq) { qq.status = "converted"; qq.receiptNo = sale.receiptNo; }
  }
  state.sales.push(sale);
  if (sale.discount) audit("discount", `${sale.receiptNo} $${money(sale.discount)}`);
  sale.items.forEach((line) => {
    const list = listPriceOf(line);
    if (Math.abs(line.price - list) > 0.004) audit("price changed", `${sale.receiptNo} ${line.sku} $${money(list)} -> $${money(line.price)}`);
  });
  state.seq += 1;
  if (bin) {
    const cust = currentCustomer();
    if (cust) cust.bin = bin;
  }
  const chk = document.getElementById("printReceiptChk");
  const wantPrint = chk ? chk.checked : true;
  if (state.settings.drawerOnCash && payments.some((p) => p.method === "Cash") && (state.settings.drawerType !== "driver" || !wantPrint)) openDrawer(false);
  resetCart();
  saveState();
  closeModal();
  renderCart();
  renderProducts();
  if (wantPrint) printSale(sale);
  else showSaleDone(sale);
}

function showSaleDone(sale) {
  const change = r2(sale.change || 0);
  openModal(`
    <h3>Sale complete</h3>
    <p>Receipt <strong>${esc(sale.receiptNo)}</strong> &mdash; total <strong>$${money(sale.total)}</strong>. No receipt printed.</p>
    ${change > 0 ? `<div class="change-due">Change due $${money(change)}</div>` : ""}
    <div class="modal-actions">
      <button type="button" class="ghost" id="doneReprint">Print receipt</button>
      <button type="button" class="primary" id="doneClose">Done</button>
    </div>
  `);
  document.getElementById("doneClose").onclick = closeModal;
  document.getElementById("doneReprint").onclick = () => { closeModal(); printSale(sale); };
}

function openPay() {
  const t0 = cartTotals();
  const t = { ...t0, total: t0.due }; // what is actually taken: the total less any exchange credit
  if (!cart.items.length) {
    alert("Add items before charging.");
    return;
  }
  openModal(`
    <h3>Take Payment</h3>
    <p>Amount due: <strong>$${money(t.total)}</strong> (${taxConfig().legacy ? "includes 10% Bahamas VAT" : "includes " + esc(taxNameShort())})</p>${t0.credit ? `<p class="hint">Sale total $${money(t0.total)}, less exchange credit $${money(t0.credit)}.${t0.total < cart.exchange.credit - 0.004 ? ` The customer is refunded the other $${money(r2(cart.exchange.credit - t0.total))}.` : ""}</p>` : ""}
    <div class="tender-grid">
      <button type="button" class="primary" id="payCash">Cash</button>
      <button type="button" class="primary" id="payCard">Card</button>
      <button type="button" class="ghost" id="paySplit">Split</button>
    </div>
    ${USE_SERVER ? `<div class="tender-grid">
      <button type="button" class="ghost" id="payCheque">Cheque</button>
      <button type="button" class="ghost" id="payTransfer">Transfer</button>
      <button type="button" class="ghost" id="payAccount" disabled>On account</button>
    </div>
    <label>Cheque number / transfer reference<input id="payRef" type="text" maxlength="60" autocomplete="off" placeholder="Needed for cheque or transfer"></label>
    <p class="hint" id="payAcctNote"></p>` : ""}
    <div id="splitBox" class="hidden">
      <label>Card amount<input id="splitCard" type="number" min="0.01" step="0.01" /></label>
      <div class="change-due" id="splitDue">Cash due $${money(t.total)}</div>
      <label>Cash tendered<input id="splitCashIn" type="number" min="0" step="0.01" /></label>
      <div class="change-due" id="splitChange">Change $0.00</div>
      <button type="button" class="primary" id="payTakeSplit">Take split payment</button>
    </div>
    <label>Cash tendered<input id="cashIn" type="number" min="0" step="0.01" value="${money(t.total)}" /></label>
    <div class="change-due" id="changePreview">Change $0.00</div>
    <label class="inline"><input id="printReceiptChk" type="checkbox" ${printReceiptPref ? "checked" : ""}> Print receipt</label>
    <div class="modal-actions">
      <button type="button" class="ghost" id="modalCancel">Cancel</button>
    </div>
  `);
  const cashIn = document.getElementById("cashIn");
  const preview = document.getElementById("changePreview");
  const updateChange = () => {
    const change = Math.max(0, Number(cashIn.value) - t.total);
    preview.textContent = `Change $${money(change)}`;
  };
  cashIn.oninput = updateChange;
  updateChange();
  // The cursor lands in the amount box with the amount already filled in and selected: type what the
  // customer handed over (it replaces the amount), or leave it for an exact payment, then press Enter to take the cash.
  let enterUsed = false;
  cashIn.onkeydown = (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (e.repeat || enterUsed) return; // a held or double-tapped Enter must not charge twice
    enterUsed = true;
    document.getElementById("payCash").click();
    setTimeout(() => { enterUsed = false; }, 2000); // allowed again if a message stopped the sale, such as too little cash
  };
  cashIn.focus();
  cashIn.select();
  document.getElementById("modalCancel").onclick = closeModal;
  document.getElementById("payCash").onclick = () => completeSale("Cash", cashIn.value);
  if (cart.exchange && t.total < 0.005) {
    // The credit covers everything: nothing to take, just finish the exchange.
    document.querySelectorAll(".tender-grid, #splitBox, #payRef, #payAcctNote").forEach((n) => n.closest("label") ? n.closest("label").remove() : n.remove());
    document.querySelector("label:has(#cashIn)")?.remove();
    document.getElementById("changePreview")?.remove();
    const done = document.createElement("button");
    done.type = "button"; done.className = "primary"; done.id = "payExchange"; done.textContent = "Complete exchange";
    done.onclick = () => completeSale("Exchange credit", 0);
    document.querySelector(".modal-actions").prepend(done);
    return;
  }
  document.getElementById("payCard").onclick = () => completeSale("Card", t.total);
  if (USE_SERVER) {
    document.getElementById("payCheque").onclick = () => completeSale("Cheque", t.total);
    document.getElementById("payTransfer").onclick = () => completeSale("Transfer", t.total);
    document.getElementById("payAccount").onclick = () => completeSale("Account", t.total);
    const note = document.getElementById("payAcctNote"), acctBtn = document.getElementById("payAccount");
    if (cart.exchange) { acctBtn.disabled = true; note.textContent = "Exchanges can't be charged to an account. Take the balance by cash, card, cheque or transfer."; return; }
    if (cart.customerId === "c1") note.textContent = "Pick a customer to charge this sale to their account.";
    else {
      note.textContent = "Checking the account...";
      window.POSApi.getAccount(cart.customerId).then((a) => {
        const room = a.availableCents / 100;
        if (a.enabled) note.textContent = `${a.name}: owes $${money(Math.max(a.balanceCents, 0) / 100)} of a $${money(a.limitCents / 100)} limit.${a.creditCents ? ` Store credit $${money(a.creditCents / 100)}.` : ""}${a.overdueCents ? ` $${money(a.overdueCents / 100)} is overdue.` : ""}`;
        else note.textContent = a.creditCents ? `${a.name} has no charge account, but holds $${money(a.creditCents / 100)} of store credit.` : `${a.name} does not have a charge account.`;
        acctBtn.disabled = t.total > (a.enabled ? room : a.creditCents / 100) + 0.004;
        if (acctBtn.disabled && a.enabled) note.textContent += ` This sale ($${money(t.total)}) is over what is available ($${money(room)}).`;
      }).catch((err) => { note.textContent = "Could not check the account: " + (err && err.message ? err.message : err); });
    }
  }
  const sc = document.getElementById("splitCard"), si = document.getElementById("splitCashIn");
  const upd = () => {
    const due = Math.max(0, r2(t.total - (Number(sc.value) || 0)));
    document.getElementById("splitDue").textContent = `Cash due $${money(due)}`;
    document.getElementById("splitChange").textContent = `Change $${money(Math.max(0, (Number(si.value) || 0) - due))}`;
  };
  sc.oninput = () => { si.value = money(Math.max(0, r2(t.total - (Number(sc.value) || 0)))); upd(); };
  si.oninput = upd;
  document.getElementById("paySplit").onclick = () => { document.getElementById("splitBox").classList.remove("hidden"); sc.focus(); };
  document.getElementById("payTakeSplit").onclick = () => completeSale("Split", si.value, sc.value);
}

function holdTicket() {
  if (cart.exchange) return alert("Finish or cancel the exchange first. It can't be held.");
  if (!cart.items.length) {
    alert("Nothing to hold.");
    return;
  }
  const cust = state.customers.find((c) => c.id === cart.customerId);
  const raw = prompt("Name or note for this held sale (so you can find it later):", cart.holdName || (cart.customerId !== "c1" && cust ? cust.name : ""));
  if (raw === null) return; // cancelled: keep the sale open
  const name = raw.trim() || `Held ${new Date().toLocaleTimeString("en-BS", { hour: "numeric", minute: "2-digit" })}`;
  const held = {
    id: Date.now(),
    name,
    items: cart.items.map((i) => ({ ...i })),
    discount: cart.discount,
    discountPct: cart.discountPct,
    customerId: cart.customerId,
    bin: els.customerBin.value
  };
  if (USE_SERVER) { serverHold(held); return; }
  state.holds.push(held);
  resetCart();
  saveState();
  renderCart();
}

function recallTicket() {
  if (!USE_SERVER) { recallTicketModal(); return; }
  // Server mode: get the current list first, so held sales from other registers show up.
  refreshHolds().then(recallTicketModal).catch((err) => alert(`Could not load held sales: ${err && err.message ? err.message : err}`));
}

function recallTicketModal() {
  if (!state.holds.length) {
    alert("No held tickets.");
    return;
  }
  openModal(`
    <h3>Recall Held Ticket</h3>
    ${state.holds.map((h, i) => {
      const gross = h.items.reduce((n, l) => n + lineAmounts(l).incVat, 0);
      const tot = r2(Math.max(0, gross - (Number(h.discount) || 0)));
      const names = h.items.slice(0, 3).map((l) => l.name).join(", ") + (h.items.length > 3 ? ", …" : "");
      return `
      <button type="button" class="ghost" data-hold="${i}" style="display:block;width:100%;text-align:left;margin-bottom:8px">
        <strong>${esc(h.name || "No name")}</strong><br />
        <span class="sku">${esc(h.items.length)} item(s) · $${money(tot)} · ${new Date(h.at || h.id).toLocaleString("en-BS")}${h.number ? " · " + esc(h.number) : ""}${h.by ? " · " + esc(h.by) : ""}</span><br />
        <span class="sku">${esc(names)}</span>
      </button>`;
    }).join("")}
    <div class="modal-actions"><button type="button" class="ghost" id="modalCancel">Close</button></div>
  `);
  document.getElementById("modalCancel").onclick = closeModal;
  els.modalCard.querySelectorAll("[data-hold]").forEach((btn) => {
    btn.onclick = async () => {
      let h;
      if (USE_SERVER) {
        // Only one register can recall a given held sale; the server decides.
        const wanted = state.holds[Number(btn.dataset.hold)];
        try {
          h = await window.POSApi.recallHold(wanted.id);
        } catch (err) {
          alert(err && err.message ? err.message : "Could not recall that held sale.");
          closeModal();
          refreshHolds().catch(() => {});
          return;
        }
        state.holds = state.holds.filter((x) => x.id !== wanted.id);
      } else {
        h = state.holds.splice(Number(btn.dataset.hold), 1)[0];
      }
      cart.items = h.items.map((i) => ({ ...i, ...taxFieldsFor(i.sku, i) }));
      cart.discount = h.discount;
      cart.discountPct = h.discountPct ?? null; // sales held on the server come back as a dollar amount
      setDiscountMode(cart.discountPct != null ? "%" : "$");
      cart.customerId = h.customerId;
      cart.holdName = h.name || "";
      els.customerBin.value = h.bin || "";
      els.discountInput.value = (cart.discountPct != null ? cart.discountPct : h.discount) || "";
      markDiscountChips();
      saveState();
      closeModal();
      renderCart();
    };
  });
}

document.querySelector(".nav").addEventListener("click", (e) => {
  const btn = e.target.closest(".nav-btn");
  if (!btn) return;
  if (btn.dataset.role === "manager" && !isManager()) return;
  switchView(btn.dataset.view);
});

els.categoryPills.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-cat]");
  if (!btn) return;
  activeCategory = btn.dataset.cat;
  renderCategories();
  renderProducts();
});

els.categoryFilter.addEventListener("change", () => {
  activeCategory = els.categoryFilter.value;
  renderCategories();
  renderProducts();
});

els.skuSearch.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    const only = filteredProducts();
    const match = findProduct(els.skuSearch.value) || (only.length === 1 ? only[0] : null);
    if (match) {
      addToCart(match);
      els.skuSearch.value = "";
      renderProducts();
    }
  }
});
els.skuSearch.addEventListener("input", renderProducts);

els.productGrid.addEventListener("click", (e) => {
  const card = e.target.closest("[data-sku]");
  if (!card) return;
  const product = state.products.find((p) => p.sku === card.dataset.sku);
  if (product) {
    addToCart(product);
    // clear the search so the next item can be typed straight away
    if (els.skuSearch.value) { els.skuSearch.value = ""; renderProducts(); }
    els.skuSearch.focus();
  }
});

els.cartBody.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-act]");
  if (!btn) return;
  if (btn.dataset.act === "qtyin") return; // clicking the quantity box must not redraw the cart (it would lose focus)
  const idx = Number(btn.dataset.idx);
  const item = cart.items[idx];
  if (!item) return;
  if (btn.dataset.act === "qty") {
    const p = state.products.find((x) => x.sku === item.sku);
    const v = Number(prompt(`Quantity of ${item.name}${item.unit ? " (" + item.unit + ")" : ""}:`, item.qty));
    if (!(v > 0) || v > 100000) return;
    if (!item.unit && !Number.isInteger(v)) return alert("This item is sold in whole units. Edit the item and set Sold by (for example ft or lb) to sell parts.");
    item.qty = r3(v);
    renderCart();
    return;
  }
  if (btn.dataset.act === "price") {
    const list = listPriceOf(item);
    const raw = prompt(taxConfig().pricesIncludeTax
      ? `New price for ${item.name} (tax included).\nList price: $${money(list)} with tax.`
      : `New price for ${item.name} (before ${taxNameShort()}).\nList price: $${money(list)} before ${taxNameShort()} ($${money(lineAmounts({ qty: 1, price: list, taxClass: item.taxClass, exempt: item.exempt }).incVat)} with ${taxNameShort()}).`, money(item.price));
    if (raw === null) return;
    const v = r2(Number(String(raw).replace(/[$,\s]/g, "")));
    if (!(v >= 0) || v > 1000000 || raw.trim() === "") return alert("Enter a price like 12.50.");
    if (!isManager()) {
      if (v > list + 0.004) return alert("Only a manager can raise a price.");
      if (v < r2(list * (1 - CASHIER_DISCOUNT_PCT)) - 0.004) return alert(`Cashiers can lower a price by up to 10% (to $${money(r2(list * (1 - CASHIER_DISCOUNT_PCT)))}). Ask a manager for more.`);
    }
    item.price = v;
    renderCart();
    return;
  }
  if (btn.dataset.act === "inc") {
    const p = state.products.find((x) => x.sku === item.sku);
    item.qty = r3(item.qty + 1);
  }
  if (btn.dataset.act === "dec") item.qty = r3(item.qty - 1);
  if (btn.dataset.act === "del" || item.qty <= 0) cart.items.splice(idx, 1);
  renderCart();
});

els.cartBody.addEventListener("change", (e) => {
  const inp = e.target.closest('[data-act="qtyin"]');
  if (!inp) return;
  const idx = Number(inp.dataset.idx);
  const item = cart.items[idx];
  if (!item) return;
  const raw = String(inp.value).trim();
  const v = Number(raw.replace(",", "."));
  if (!(v > 0) || v > 100000) {
    if (raw !== "" && v === 0) { cart.items.splice(idx, 1); renderCart(); els.skuSearch.focus(); return; }
    inp.value = item.qty;
    if (raw === "") return;
    return alert("Enter a quantity above 0, for example 1.5.");
  }
  if (!item.unit && !Number.isInteger(v)) {
    inp.value = item.qty;
    return alert("This item is sold in whole units. Edit the item and set Sold by (for example ft or lb) to sell parts.");
  }
  item.qty = r3(v);
  renderCart();
  els.skuSearch.focus();
});
els.cartBody.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.target.closest('[data-act="qtyin"]')) { e.preventDefault(); e.target.blur(); }
});

const CASHIER_DISCOUNT_PCT = 0.10;
function discountCap() {
  if (isManager()) return Infinity;
  const gross = r2(cart.items.reduce((s, i) => s + lineAmounts(i).incVat, 0));
  return r2(gross * CASHIER_DISCOUNT_PCT);
}
// ---------- Discount: type a $ amount or a %, or tap a preset ----------
// Cashiers are limited to 10% of the sale (the server checks this too when sign-in is on). Managers have no limit.
const DISCOUNT_PRESETS = [5, 10, 15, 20]; // edit this list to change the preset buttons
const discountModeEl = document.getElementById("discountMode");
const discountChipsEl = document.getElementById("discountChips");
function discountCapPct() { return isManager() ? 100 : CASHIER_DISCOUNT_PCT * 100; }
function setDiscountMode(m) {
  discountModeEl.value = m;
  els.discountInput.placeholder = m === "%" ? "Discount %" : "Discount $";
  els.discountInput.step = m === "%" ? "0.1" : "0.01";
}
function markDiscountChips() {
  discountChipsEl.querySelectorAll("[data-pct]").forEach((b) => b.classList.toggle("active", cart.discountPct != null && Number(b.dataset.pct) === cart.discountPct));
}
function clearDiscount() {
  cart.discount = 0; cart.discountPct = null; els.discountInput.value = "";
  renderCart(); markDiscountChips();
}
discountChipsEl.innerHTML = DISCOUNT_PRESETS.map((p) => `<button type="button" class="disc-chip" data-pct="${p}">${p}%</button>`).join("") + `<button type="button" class="disc-chip" data-pct="none">Clear</button>`;
discountChipsEl.addEventListener("click", (e) => {
  const b = e.target.closest("[data-pct]");
  if (!b) return;
  if (b.dataset.pct === "none") return clearDiscount();
  if (!cart.items.length) return alert("Add items first, then apply a discount.");
  const pct = Number(b.dataset.pct);
  if (pct > discountCapPct() + 0.0001) return alert(`Cashiers can discount up to ${discountCapPct()}%. Ask a manager for more.`);
  setDiscountMode("%");
  cart.discountPct = pct;
  els.discountInput.value = b.dataset.pct;
  renderCart(); markDiscountChips();
});
discountModeEl.addEventListener("change", () => {
  const m = discountModeEl.value, t = cartTotals(), gross = r2(t.subtotal + t.vat);
  setDiscountMode(m);
  if (!t.discount) { cart.discountPct = null; els.discountInput.value = ""; }
  else if (m === "%") { cart.discountPct = gross ? r2(t.discount / gross * 100) : null; els.discountInput.value = cart.discountPct ?? ""; }
  else { cart.discountPct = null; cart.discount = t.discount; els.discountInput.value = money(t.discount); }
  renderCart(); markDiscountChips();
});
els.discountInput.addEventListener("input", () => {
  let v = Math.max(0, Number(els.discountInput.value) || 0);
  if (discountModeEl.value === "%") {
    const capPct = discountCapPct();
    if (v > capPct) {
      alert(capPct >= 100 ? "A discount cannot be more than 100%." : `Cashiers can discount up to ${capPct}%. Ask a manager for more.`);
      v = capPct;
      els.discountInput.value = String(capPct);
    }
    cart.discountPct = els.discountInput.value === "" ? null : v;
    if (cart.discountPct == null) cart.discount = 0;
  } else {
    const cap = discountCap();
    if (v > cap) {
      alert(`Cashiers can discount up to 10% ($${money(cap)}). Ask a manager for more.`);
      v = cap;
      els.discountInput.value = cap ? money(cap) : "";
    }
    cart.discountPct = null;
    cart.discount = v;
  }
  renderCart(); markDiscountChips();
});

els.customerBin.addEventListener("input", () => {
  cart.bin = els.customerBin.value.replace(/\D/g, "").slice(0, 10);
  els.customerBin.value = cart.bin;
});

document.getElementById("payBtn").onclick = openPay;
document.getElementById("holdBtn").onclick = holdTicket;
document.getElementById("recallBtn").onclick = recallTicket;
document.getElementById("returnBtn").onclick = returnLookup;
document.getElementById("exchangeBar").addEventListener("click", (e) => {
  if (!e.target.closest("#exCancel")) return;
  if (confirm("Cancel this exchange? Nothing has been refunded yet. The items on the register stay.")) { cart.exchange = null; renderCart(); }
});
document.getElementById("clearBtn").onclick = () => {
  if (cart.items.length && !confirm("Clear the current sale?")) return;
  resetCart();
  renderCart();
};
document.getElementById("customerPickBtn").onclick = pickCustomer;
document.getElementById("addProductBtn").onclick = () => productForm();
document.getElementById("addCustomerBtn").onclick = () => customerForm();
document.getElementById("invSearch").oninput = renderInventory;
document.getElementById("salesSearch").oninput = renderSales;
document.getElementById("salesPreset").onchange = (e) => {
  if (e.target.value !== "custom" && e.target.value !== "all") [document.getElementById("salesFrom").value, document.getElementById("salesTo").value] = presetRange(e.target.value);
  renderSales();
};
["salesFrom", "salesTo"].forEach((id) => { document.getElementById(id).onchange = () => { document.getElementById("salesPreset").value = "custom"; renderSales(); }; });
document.getElementById("custSearch").oninput = renderCustomers;

document.getElementById("inventoryBody").addEventListener("click", (e) => {
  const sku = e.target.closest("[data-edit-sku]")?.dataset.editSku;
  if (sku) productForm(state.products.find((p) => p.sku === sku));
});

document.getElementById("salesBody").addEventListener("click", (e) => {
  const no = e.target.closest("[data-reprint]")?.dataset.reprint;
  if (!no) return;
  const sale = state.sales.find((s) => s.receiptNo === no);
  if (sale) printSale(sale);
});

document.getElementById("customersBody").addEventListener("click", (e) => {
  const useId = e.target.closest("[data-use-cust]")?.dataset.useCust;
  const editId = e.target.closest("[data-edit-cust]")?.dataset.editCust;
  if (useId) {
    cart.customerId = useId;
    const cust = currentCustomer();
    els.customerBin.value = cust.bin || "";
    switchView("register");
    renderCart();
  }
  if (editId) customerForm(state.customers.find((c) => c.id === editId));
});

function renderDrawerSettings() {
  const t = state.settings.drawerType;
  const el = document.getElementById("drawerStatus");
  if (el) el.textContent = t === "serial" ? "Connected by serial / COM port." : t === "usb" ? "Connected by USB printer." : t === "helper" ? "Using the drawer helper (sends the signal straight to the printer; no receipt slip is printed)." : t === "driver" ? "Using the printer driver. Turn on its open-drawer setting in Windows; cash sales with no receipt print a small slip so the drawer still opens." : "Not set up. The drawer will only open if the printer is set to open it when printing.";
  const c = document.getElementById("drawerOnCash");
  if (c) c.checked = !!state.settings.drawerOnCash;
  // highlight the connection method that is in use
  [["drawerHelperBtn", "helper", "Use drawer helper (recommended)"], ["drawerDriverBtn", "driver", "Use printer driver (prints a slip)"], ["drawerUsbBtn", "usb", "Connect USB printer"], ["drawerSerialBtn", "serial", "Connect serial / COM port"]].forEach(([id, key, label]) => {
    const b = document.getElementById(id);
    if (!b) return;
    const on = t === key;
    b.classList.toggle("primary", on);
    b.classList.toggle("ghost", !on);
    b.textContent = on ? `\u2713 ${label.replace(/^Connect /, "")} (in use)` : label;
  });
  if (el) el.style.cssText = t ? "font-weight:600;color:#1e6b1e" : "font-weight:600;color:#b45309";
}
document.getElementById("drawerOnCash").onchange = (e) => { state.settings.drawerOnCash = e.target.checked; saveState(); };
document.getElementById("drawerSerialBtn").onclick = async () => {
  if (!navigator.serial) return alert("Use Chrome or Edge for this.");
  try { await navigator.serial.requestPort(); state.settings.drawerType = "serial"; audit("drawer connected", "serial"); saveState(); renderDrawerSettings(); }
  catch (err) { if (err.name !== "NotFoundError") alert("Could not connect: " + err.message); }
};
document.getElementById("drawerUsbBtn").onclick = async () => {
  if (!navigator.usb) return alert("Use Chrome or Edge for this.");
  try { await navigator.usb.requestDevice({ filters: [] }); state.settings.drawerType = "usb"; audit("drawer connected", "usb"); saveState(); renderDrawerSettings(); }
  catch (err) { if (err.name !== "NotFoundError") alert("Could not connect: " + err.message); }
};
document.getElementById("drawerHelperBtn").onclick = () => { state.settings.drawerType = "helper"; audit("drawer connected", "drawer helper"); saveState(); renderDrawerSettings(); };
document.getElementById("drawerDriverBtn").onclick = () => { state.settings.drawerType = "driver"; audit("drawer connected", "printer driver"); saveState(); renderDrawerSettings(); };
document.getElementById("drawerTestBtn").onclick = async () => { if (await openDrawer(true)) alert("Pulse sent. The drawer should have opened."); };
document.getElementById("drawerClearBtn").onclick = () => { state.settings.drawerType = ""; audit("drawer disconnected"); saveState(); renderDrawerSettings(); };

document.getElementById("saveSettingsBtn").onclick = () => {
  // Read the sign-in tick box now: re-drawing the form below would reset it.
  const signInWanted = USE_SERVER && Boolean(document.getElementById("setRequireSignIn").checked);
  const oversellWanted = USE_SERVER && Boolean(document.getElementById("setAllowOversell").checked);
  state.settings.storeName = document.getElementById("setStoreName").value.trim();
  state.settings.legalName = document.getElementById("setLegalName").value.trim();
  state.settings.addr1 = document.getElementById("setAddr1").value.trim();
  state.settings.addr2 = document.getElementById("setAddr2").value.trim();
  state.settings.phone = document.getElementById("setPhone").value.trim();
  state.settings.email = document.getElementById("setEmail").value.trim();
  state.settings.vatNo = document.getElementById("setVatNo").value.trim();
  state.settings.footer = document.getElementById("setFooter").value.trim();
  state.settings.registerId = document.getElementById("setRegisterId").value.trim();
  state.settings.vatPct = 10;
  audit("settings saved");
  saveState();
  renderSettingsForm();
  if (USE_SERVER) { serverSaveSettings(signInWanted, oversellWanted); return; }
  alert("Settings saved.");
};

els.modal.addEventListener("click", (e) => {
  if (e.target === els.modal) closeModal();
});


// ---------- Staff login ----------
let session = null;
function isManager() { return !!session && session.role === "manager"; }

function applyRole() {
  document.querySelectorAll("[data-role='manager']").forEach((b) => b.classList.toggle("hidden", !isManager()));
  els.cashierName.textContent = session ? session.name : "—";
  const active = document.querySelector(".view.active");
  if (active && !isManager() && ["view-inventory", "view-settings", "view-reports", "view-labels", "view-stock", "view-accounts"].includes(active.id)) switchView("register");
}

function showLogin() {
  session = null;
  applyRole();
  const modal = document.getElementById("login");
  document.getElementById("loginUser").innerHTML = state.users.map((u) => `<option value="${esc(u.id)}">${esc(u.name)}</option>`).join("");
  document.getElementById("loginPin").value = "";
  showRecoverPanel(false);
  modal.classList.remove("hidden");
  document.getElementById("loginPin").focus();
}

function tryLogin() {
  if (USE_SERVER) { serverLogin(); return; }
  if (folderStatus === "needs-permission") reconnectFolder();
  const sec = state.security;
  if (Date.now() < sec.until) return alert(`Too many wrong PINs. Try again in ${Math.ceil((sec.until - Date.now()) / 1000)} seconds.`);
  const u = state.users.find((x) => x.id === document.getElementById("loginUser").value);
  const pin = document.getElementById("loginPin").value;
  if (!u || hashPin(pin, u.salt) !== u.hash) {
    sec.fails += 1;
    audit("login failed", u ? u.name : "unknown user");
    if (sec.fails >= 5) { sec.until = Date.now() + 5 * 60 * 1000; sec.fails = 0; audit("login locked", "5 wrong PINs, locked 5 minutes"); }
    saveState();
    alert(sec.until > Date.now() ? "Too many wrong PINs. Locked for 5 minutes." : "Wrong PIN.");
    document.getElementById("loginPin").value = "";
    return;
  }
  sec.fails = 0; sec.until = 0;
  session = u;
  lastActive = Date.now();
  document.getElementById("login").classList.add("hidden");
  applyRole();
  audit("login", u.name);
  if (u.role === "manager" && !state.recovery && u.hash !== hashPin("1234", u.salt)) setTimeout(() => { if (confirm("No recovery code is set. Without one, a forgotten manager PIN cannot be reset.\nCreate one now?")) createRecovery(); }, 100);
  if (u.hash === hashPin("1234", u.salt)) setTimeout(() => { alert("Set a new PIN now. The default PIN 1234 must be changed."); userForm(u, true); }, 50);
}

document.getElementById("loginBtn").onclick = tryLogin;
document.getElementById("loginPin").addEventListener("keydown", (e) => { if (e.key === "Enter") tryLogin(); });
// Single-user setup: no sign-out button needed.
document.getElementById("logoutBtn").classList.add("hidden");

// Signs in automatically as the (only) manager so the login screen never appears.
function autoSignIn() {
  const u = state.users.find((x) => x.role === "manager") || state.users[0];
  session = u;
  lastActive = Date.now();
  document.getElementById("login").classList.add("hidden");
  applyRole();
}

function renderUsers() {
  updateRecoveryStatus();
  const box = document.getElementById("usersList");
  if (!box) return;
  box.innerHTML = state.users.map((u) => `
    <div class="user-row"><span>${esc(u.name)} <em>(${esc(u.role)})</em></span>
    <span><button type="button" class="link-btn" data-edit-user="${esc(u.id)}">Edit</button></span></div>`).join("");
}

function userForm(user, force) {
  const u = user || { id: `u${Date.now()}`, name: "", pin: "", role: "cashier" };
  openModal(`
    <h3>${user ? "Edit Staff" : "New Staff"}</h3>
    <form class="stack-form" id="userForm">
      <label>Name<input name="name" value="${esc(u.name)}" required></label>
      <label>PIN (6 to 8 digits recommended, 4 minimum)<input name="pin" type="password" value="" inputmode="numeric" maxlength="8" ${user && !force ? "" : "required"} placeholder="${user && !force ? "leave blank to keep current" : ""}" autocomplete="new-password"></label>
      <label>Role<select name="role"><option value="cashier" ${u.role === "cashier" ? "selected" : ""}>Cashier</option><option value="manager" ${u.role === "manager" ? "selected" : ""}>Manager</option></select></label>
      <div class="modal-actions">
        ${user && !force ? '<button type="button" class="ghost danger" id="userDelete">Delete</button>' : ""}
        <button type="button" class="ghost" id="modalCancel">Cancel</button>
        <button class="primary" type="submit">Save</button>
      </div>
    </form>`);
  document.getElementById("modalCancel").onclick = closeModal;
  if (force) document.getElementById("modalCancel").classList.add("hidden");
  const managers = (list) => list.filter((x) => x.role === "manager").length;
  const del = document.getElementById("userDelete");
  if (del) del.onclick = () => {
    if (USE_SERVER) { serverRemoveStaff(u); return; }
    if (u.id === session.id) return alert("You can't delete the account you're signed in with.");
    if (u.role === "manager" && managers(state.users) < 2) return alert("Keep at least one manager.");
    if (!confirm(`Delete ${u.name}?`)) return;
    state.users = state.users.filter((x) => x.id !== u.id);
    audit("staff deleted", u.name);
    saveState(); closeModal(); renderUsers();
  };
  document.getElementById("userForm").onsubmit = (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const pinIn = String(fd.get("pin")).trim();
    if (USE_SERVER) { serverSaveStaff(user, String(fd.get("name")).trim(), String(fd.get("role")), pinIn); return; }
    const next = { id: u.id, name: String(fd.get("name")).trim(), role: String(fd.get("role")), salt: u.salt, hash: u.hash };
    if (pinIn || !user || force) {
      if (!/^\d{4,8}$/.test(pinIn)) return alert("PIN must be 4 to 8 digits.");
      if (isWeakPin(pinIn)) return alert("That PIN is too easy to guess. Avoid repeats and 1234-style runs.");
      next.salt = newSalt();
      next.hash = hashPin(pinIn, next.salt);
    }
    const others = state.users.filter((x) => x.id !== u.id);
    if (others.some((x) => x.name.toLowerCase() === next.name.toLowerCase())) return alert("That name is already used.");
    if (u.role === "manager" && next.role !== "manager" && managers(others) < 1) return alert("Keep at least one manager.");
    const idx = state.users.findIndex((x) => x.id === u.id);
    if (idx >= 0) state.users[idx] = next; else state.users.push(next);
    if (session && session.id === u.id) { session = next; applyRole(); }
    audit(user ? "staff edited" : "staff added", `${next.name} (${next.role})${pinIn ? ", PIN changed" : ""}`);
    saveState(); closeModal(); renderUsers();
    if (force) setTimeout(() => createRecovery(true), 150);
  };
}
document.getElementById("addUserBtn").onclick = () => userForm();
document.getElementById("usersList").addEventListener("click", (e) => {
  const id = e.target.closest("[data-edit-user]")?.dataset.editUser;
  if (id) userForm(state.users.find((x) => x.id === id));
});

// ---------- Void, receive stock ----------
document.getElementById("salesBody").addEventListener("click", (e) => {
  const no = e.target.closest("[data-void]")?.dataset.void;
  if (!no || !isManager()) return;
  const s = state.sales.find((x) => x.receiptNo === no);
  if (!s || s.voided) return;
  if (s.exchangeFrom) return alert(`This sale was an exchange for ${s.exchangeFrom}, so it can't be voided. Use Return on it instead.`);
  if (s.returns?.length) return alert("This sale already has returns, so it can't be voided.");
  if (!confirm(`Void ${no} for $${money(s.total)}?\nThis returns the items to stock.`)) return;
  const reason = "";
  if (USE_SERVER) { serverVoid(s, reason); return; }
  s.items.forEach((line) => {
    const p = state.products.find((x) => x.sku === line.sku);
    if (p && !p.noTrack) p.stock = r3(p.stock + line.qty);
  });
  s.voided = true; s.voidReason = reason.trim(); s.voidedBy = session.name; s.voidedAt = new Date().toISOString();
  audit("void", `${no} $${money(s.total)} ${s.voidReason}`);
  saveState(); renderSales(); renderProducts();
});

document.getElementById("inventoryBody").addEventListener("click", (e) => {
  const sku = e.target.closest("[data-recv]")?.dataset.recv;
  if (!sku) return;
  const p = state.products.find((x) => x.sku === sku);
  const n = Number(prompt(`Receive stock for ${p.name}. Quantity to add (negative to remove):`));
  if (!p || !n) return;
  let newUnit = "";
  if (!p.unit && !Number.isInteger(n)) {
    newUnit = (prompt(`${p.name} is currently counted in whole units. To receive ${n}, type what it is sold by (ft, yd, m, lb, gal):`, "ft") || "").trim().slice(0, 8);
    if (!newUnit) return;
  }
  if (USE_SERVER) {
    if (newUnit) {
      (async () => {
        try {
          const saved = await window.POSApi.updateProduct(p.sku, { ...p, unit: newUnit, exempt: Boolean(p.exempt) }, p.version);
          const i = state.products.findIndex((x) => x.sku === saved.sku);
          if (i >= 0) state.products[i] = saved;
          if (p.noTrack && !confirm(`${p.name} is not tracked. Start tracking it with ${n} on hand?`)) return;
          serverAdjust(state.products[i >= 0 ? i : 0], n);
        } catch (err) { await serverSaveFailed(err, "item"); }
      })();
      return;
    }
    if (p.noTrack && !confirm(`${p.name} is not tracked. Start tracking it with ${n} on hand?`)) return;
    serverAdjust(p, n);
    return;
  }
  if (newUnit) p.unit = newUnit;
  if (p.noTrack) {
    if (!confirm(`${p.name} is not tracked. Start tracking it with ${n} on hand?`)) return;
    p.noTrack = false; p.stock = 0;
  }
  if (p.stock + n < 0) return alert("Stock can't go below zero.");
  p.stock = r3(p.stock + n);
  audit("stock adjusted", `${p.sku} ${n > 0 ? "+" : ""}${n}`);
  saveState(); renderInventory(); renderProducts();
});

// ---------- End of day report ----------
function reportData(day) {
  const dayOf = (iso) => new Date(iso).toLocaleDateString("en-CA");
  const sales = state.sales.filter((s) => dayOf(s.at) === day);
  const refunds = [];
  state.sales.forEach((s) => {
    (s.returns || []).forEach((r) => { if (dayOf(r.at) === day) refunds.push({ ...r, pay: r.pay || splitRefund(s, r.refund) }); });
    if (s.voided && s.voidedAt && dayOf(s.voidedAt) === day) refunds.push({ isVoid: true, lines: s.items, exVat: netEx(s), vat: netVat(s), refund: s.total, pay: paymentsOf(s) });
  });
  const sum = (arr, k) => r2(arr.reduce((a, x) => a + x[k], 0));
  const rets = refunds.filter((r) => !r.isVoid), voids = refunds.filter((r) => r.isVoid);
  const layIn = (m) => state.layaways.flatMap((l) => l.payments.filter((p) => dayOf(p.at) === day && (!m || p.method === m)));
  const layOut = (m) => state.layaways.filter((l) => l.cancel && dayOf(l.cancel.at) === day).flatMap((l) => l.cancel.pay.filter((p) => !m || p.method === m));
  const payTot = (m) => r2(sales.reduce((a, s) => a + newPayOf(s, m), 0) + layIn(m).reduce((a, p) => a + p.amount, 0) - refunds.reduce((a, r) => a + r.pay.filter((p) => p.method === m).reduce((x, p) => x + p.amount, 0), 0) - layOut(m).reduce((a, p) => a + p.amount, 0));
  const payCnt = (m) => sales.filter((s) => newPayOf(s, m) > 0).length + layIn(m).length;
  // Customers paying their accounts (money in) and store credit paid back (money out), by how the money moved.
  const moves = (state.acctMoves || []).filter((m) => dayOf(m.at) === day);
  const moveNet = (m) => r2(-moves.filter((x) => x.method === m).reduce((a, x) => a + x.amountCents, 0) / 100);
  const acctPaid = moves.filter((x) => x.kind === "payment");
  const items = {};
  sales.forEach((s) => s.items.forEach((i) => { items[i.name] = (items[i.name] || 0) + i.qty; }));
  refunds.forEach((r) => r.lines.forEach((i) => { items[i.name] = (items[i.name] || 0) - i.qty; }));
  const top = Object.entries(items).filter(([, q]) => q > 0).sort((a, b) => b[1] - a[1]).slice(0, 5);
  return {
    count: sales.length,
    subtotal: r2(sales.reduce((a, x) => a + netEx(x), 0) - sum(refunds, "exVat")), vat: r2(sales.reduce((a, x) => a + netVat(x), 0) - sum(refunds, "vat")),
    discount: sum(sales, "discount"), total: r2(sum(sales, "total") - sum(refunds, "refund")),
    cashTotal: r2(payTot("Cash") + moveNet("Cash")), cashCount: payCnt("Cash"),
    cardTotal: r2(payTot("Card") + moveNet("Card")), cardCount: payCnt("Card"),
    chequeTotal: r2(payTot("Cheque") + moveNet("Cheque")), transferTotal: r2(payTot("Transfer") + moveNet("Transfer")),
    onAccountTotal: payTot("Account"), acctPaidTotal: r2(acctPaid.reduce((a, x) => a - x.amountCents, 0) / 100), acctPaidCount: acctPaid.length,
    retCount: rets.length, retTotal: sum(rets, "refund"), voids: voids.length, voidTotal: sum(voids, "refund"), layInTotal: r2(layIn().reduce((a, p) => a + p.amount, 0)), layInCount: layIn().length, layOutTotal: r2(layOut().reduce((a, p) => a + p.amount, 0)), layOwing: r2(state.layaways.filter((l) => l.status === "open").reduce((a, l) => a + layBal(l), 0)), top
  };
}

function renderReport() {
  const input = document.getElementById("reportDate");
  if (!input.value) input.value = new Date().toLocaleDateString("en-CA");
  const d = reportData(input.value);
  const cell = (a, b) => `<div><span>${a}</span><strong>${b}</strong></div>`;
  document.getElementById("reportOut").innerHTML = `
    <div class="report-grid">
      ${cell("Sales", d.count)}${cell("Net sales ex VAT", "$" + money(d.subtotal))}${cell("Net VAT collected", "$" + money(d.vat))}
      ${cell("Discounts given (incl VAT)", "$" + money(d.discount))}${cell("Net total sales", "$" + money(d.total))}
      ${cell(`Cash expected (${d.cashCount} sales)`, "$" + money(d.cashTotal))}${cell(`Card (${d.cardCount})`, "$" + money(d.cardTotal))}${d.chequeTotal ? cell("Cheques", "$" + money(d.chequeTotal)) : ""}${d.transferTotal ? cell("Bank transfers", "$" + money(d.transferTotal)) : ""}${cell("Charged to accounts", "$" + money(d.onAccountTotal))}${cell(`Account payments received (${d.acctPaidCount})`, "$" + money(d.acctPaidTotal))}
      ${cell(`Returns (${d.retCount})`, "-$" + money(d.retTotal))}${cell(`Voids (${d.voids})`, "-$" + money(d.voidTotal))}${cell(`Layaway payments in (${d.layInCount})`, "$" + money(d.layInTotal))}${cell("Layaway refunds", "-$" + money(d.layOutTotal))}${cell("Layaway still owing (all)", "$" + money(d.layOwing))}
    </div>
    <p class="hint">Totals are net of returns and voids made on this date. Cash and card include layaway payments and customer account payments taken that day, but layaway items count as sales only when completed.</p>
    <h3>Top items</h3>
    <ul>${d.top.map(([n, q]) => `<li>${esc(n)}: ${q}</li>`).join("") || "<li>No sales on this day.</li>"}</ul>`;
}

function printReport() {
  const day = document.getElementById("reportDate").value;
  const d = reportData(day);
  const row = (a, b) => `<div class="row"><span>${a}</span><span>${b}</span></div>`;
  els.printRoot.innerHTML = `<article class="receipt">
    <div class="center store">${esc(state.settings.storeName)}</div>
    <div class="center bold">END OF DAY REPORT</div>
    <div class="center">${esc(day)}</div>
    <div class="center tiny">Printed by ${esc(session ? session.name : "")} ${new Date().toLocaleString("en-BS")}</div>
    <hr class="dash" />
    ${row("Sales", d.count)}${row("Subtotal ex VAT", "$" + money(d.subtotal))}${row(taxConfig().legacy ? "VAT 10%" : esc(taxNameShort()), "$" + money(d.vat))}
    ${row("Discounts", "$" + money(d.discount))}${row("NET TOTAL SALES", "$" + money(d.total))}
    <hr class="dash" />
    ${row("Cash (" + d.cashCount + ")", "$" + money(d.cashTotal))}${row("Card (" + d.cardCount + ")", "$" + money(d.cardTotal))}${d.chequeTotal ? row("Cheques", "$" + money(d.chequeTotal)) : ""}${d.transferTotal ? row("Bank transfers", "$" + money(d.transferTotal)) : ""}${row("Charged to accounts", "$" + money(d.onAccountTotal))}${row("Account payments in (" + d.acctPaidCount + ")", "$" + money(d.acctPaidTotal))}
    ${row("Returns (" + d.retCount + ")", "-$" + money(d.retTotal))}${row("Voids (" + d.voids + ")", "-$" + money(d.voidTotal))}${row("Layaway in (" + d.layInCount + ")", "$" + money(d.layInTotal))}${row("Layaway refunds", "-$" + money(d.layOutTotal))}
    <hr class="dash" />
    <div class="bold">Top items</div>
    ${d.top.map(([n, q]) => row(esc(n), q)).join("")}
    <hr class="dash" /><div class="center tiny">Count the drawer and compare to Cash above.</div>
  </article>`;
  window.print();
}
document.getElementById("reportDate").onchange = renderReport;
document.getElementById("printReportBtn").onclick = printReport;

// ---------- Backup / export / import ----------
function download(name, text, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const stamp = () => new Date().toLocaleDateString("en-CA");

document.getElementById("exportBackupBtn").onclick = () => {
  download(`pos-backup-${stamp()}.json`, JSON.stringify({
    products: state.products, customers: state.customers, sales: state.sales, holds: state.holds,
    settings: state.settings, seq: state.seq, users: state.users, audit: state.audit, recovery: state.recovery, quotes: state.quotes, quoteSeq: state.quoteSeq, shifts: state.shifts, counts: state.counts, receipts: state.receipts, layaways: state.layaways, layawaySeq: state.layawaySeq, layawayPolicy: state.layawayPolicy, lastBackupAt: Date.now()
  }, null, 2), "application/json");
  state.lastBackupAt = Date.now();
  audit("backup exported");
  updateBackupNote();
};

document.getElementById("exportSalesBtn").onclick = () => {
  const q = csvCell;
  const head = ["Receipt", "Date", "Cashier", "Customer", "BIN", "NetExVAT", "VAT", "Discount", "Total", "Tender", "Cash", "Card", "Status"];
  const rows = state.sales.map((s) => [s.receiptNo, s.at, s.cashier, s.customerName, s.bin, money(netEx(s)), money(netVat(s)), money(s.discount), money(s.total), s.tender, money(payOf(s, "Cash")), money(payOf(s, "Card")), s.voided ? "VOID" : "OK"].map(q).join(","));
  download(`sales-${stamp()}.csv`, [head.map(q).join(","), ...rows].join("\n"), "text/csv");
};

document.getElementById("exportItemsBtn").onclick = () => {
  const q = csvCell;
  const head = ["SKU", "Barcode", "Name", "Category", "OnHand", "Cost", "Price", "Track", "Alt", "Tax", "Unit", "ItemDescription"];
  const rows = state.products.map((p) => [p.sku, p.barcode, p.name, p.category, p.stock, money(p.cost), money(p.price), p.noTrack ? "no" : "yes", p.alt || "", "Tax", p.unit || "", p.desc || ""].map(q).join(","));
  download(`inventory-${stamp()}.csv`, [head.map(q).join(","), ...rows].join("\n"), "text/csv");
};

document.getElementById("importBackupInput").onchange = (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file || serverBulkBlocked()) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = JSON.parse(reader.result);
      if (!Array.isArray(data.products) || !Array.isArray(data.sales) || !data.settings) throw new Error("not a POS backup");
      if (!confirm("Replace ALL current data with this backup?")) return;
      if (data.users && !data.users.every((u) => u && u.name && (u.hash || u.pin))) throw new Error("bad users");
      data.audit = (data.audit || []).concat({ at: new Date().toISOString(), user: session ? session.name : "-", action: "backup imported", detail: file.name });
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
      location.reload();
    } catch (err) {
      alert("That file isn't a valid POS backup.");
    }
  };
  { const h0 = reader.onload; reader.onload = () => { try { h0(); } catch (err) { alert("Import failed: " + err.message + "\nNothing was changed."); console.error(err); } }; reader.readAsText(file); }
};

renderSettingsForm();
renderCategories();
renderProducts();
renderCart();
tickClock();
setInterval(tickClock, 1000);
// ---------- Audit log, idle sign-out, backup reminder ----------
const IDLE_MS = 10 * 60 * 1000;
let lastActive = Date.now();
function audit(action, detail = "") {
  state.audit.push({ at: new Date().toISOString(), user: session ? session.name : "-", action, detail });
  if (state.audit.length > 2000) state.audit.splice(0, state.audit.length - 2000);
  saveState();
}
function renderAudit() {
  const box = document.getElementById("auditList");
  if (!box) return;
  box.innerHTML = state.audit.slice(-40).reverse().map((a) =>
    `<div class="audit-row"><span>${esc(new Date(a.at).toLocaleString("en-BS"))}</span><span>${esc(a.user)}</span><span>${esc(a.action)}</span><span>${esc(a.detail)}</span></div>`).join("") || "<p class=\"hint\">Nothing logged yet.</p>";
}
["pointerdown", "keydown"].forEach((ev) => document.addEventListener(ev, () => { lastActive = Date.now(); }, true));
// Idle auto sign-out removed (single-user setup).

// In server mode the backups are made by the server, not by this browser.
let serverBackupInfo = null;
async function refreshServerBackup() {
  if (!USE_SERVER) return;
  try { serverBackupInfo = await window.POSApi.getBackups(); } catch (e) { serverBackupInfo = serverBackupInfo && { ...serverBackupInfo, unreachable: true }; }
  updateBackupNote();
}
function serverBackupProblem(b) {
  if (!b) return "";
  if (b.last && b.last.ok === false) return "The last backup failed.";
  if (!b.newestAt) return "No backup has been made yet.";
  if (Date.now() - new Date(b.newestAt).getTime() > 26 * 3600e3) return "The last backup is more than a day old.";
  if (b.secondDir && (!b.secondNewestAt || Date.now() - new Date(b.secondNewestAt).getTime() > 26 * 3600e3)) return "The second backup place is not up to date.";
  if (b.last && b.last.secondOk === false) return "The second copy of the last backup failed.";
  if (b.latestProblem) return "The copy saved after each change is failing: " + b.latestProblem;
  return "";
}
function showBackupDetails() {
  const b = serverBackupInfo;
  if (!b) return alert("Backup information is not available yet.");
  const when = (iso) => (iso ? new Date(iso).toLocaleString("en-BS") : "never");
  const problem = serverBackupProblem(b);
  openModal(`<h3>Backups</h3>
    ${problem ? `<p class="hint" style="color:#a00"><strong>${esc(problem)}</strong>${b.last && b.last.error ? " " + esc(b.last.error) : ""}${b.last && b.last.secondError ? " " + esc(b.last.secondError) : ""}</p>` : `<p class="hint">Backups are working.</p>`}
    <div class="report-grid">
      <div><span>Newest backup</span><strong>${esc(when(b.newestAt))}</strong></div>
      <div><span>Kept on the main PC</span><strong>${esc(String(b.backups.length))}</strong></div>
      <div><span>Second place</span><strong>${b.secondDir ? esc(b.secondDir) : "not set"}</strong></div>
      <div><span>Newest there</span><strong>${b.secondDir ? esc(when(b.secondNewestAt)) : "-"}</strong></div>
      <div><span>Saved after last change</span><strong>${esc(when(b.latestAt))}</strong></div>
      <div><span>More places</span><strong>${b.moreDirs && b.moreDirs.length ? esc(b.moreDirs.join(", ")) : "none"}</strong></div>
    </div>
    <p class="hint">Saved on the main PC in: ${esc(b.dir)}. ${b.secondDir ? "" : "To keep a second copy on a USB drive or another disk, see the Recovery sheet (data/backup.json)."}</p>
    <div class="modal-actions"><button type="button" class="ghost" id="modalCancel">Close</button><button class="primary" type="button" id="backupNowBtn">Back up now</button></div>`);
  document.getElementById("modalCancel").onclick = closeModal;
  document.getElementById("backupNowBtn").onclick = async (e) => {
    e.target.disabled = true; e.target.textContent = "Backing up...";
    try { await window.POSApi.runBackup(); } catch (err) { alert(`Backup failed: ${err && err.message ? err.message : err}`); }
    await refreshServerBackup();
    closeModal(); showBackupDetails();
  };
}

function updateBackupNote() {
  const el = document.getElementById("backupNote");
  if (!el) return;
  if (USE_SERVER) {
    const b = serverBackupInfo;
    const problem = serverBackupProblem(b);
    el.style.cursor = "pointer";
    el.title = "Click for backup details";
    el.onclick = showBackupDetails;
    // Like the single-till POS: say plainly that automatic backup is ON, when the last change was saved, and where the copy goes.
    const places = b && b.copyDirs && b.copyDirs.length ? b.copyDirs : (b && b.secondDir ? [b.secondDir] : []);
    const savedAt = b && b.latestAt ? new Date(b.latestAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
    el.textContent = !b ? "Server backup: checking..." : problem ? `Backup problem: ${problem}`
      : `Auto-backup ON${savedAt ? ": last change saved " + savedAt : ""}. ${places.length ? "Copy on " + places.join(", ") : "THIS PC ONLY: no second place set (run Set Backup Folder)"}`;
    el.classList.toggle("warn", Boolean(b) && (Boolean(problem) || !places.length));
    return;
  }
  const age = Date.now() - state.lastBackupAt;
  el.textContent = !state.lastBackupAt ? "No backup yet" : age < 3600e3 ? "Backed up just now" : `Backed up ${Math.floor(age / 3600e3)} h ago`;
  el.classList.toggle("warn", !state.lastBackupAt || age > 24 * 3600e3);
}
updateBackupNote();
setInterval(updateBackupNote, 60000);
if (USE_SERVER) setInterval(refreshServerBackup, 60 * 1000);
navigator.storage?.persist?.();

function csvCell(v) {
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}
function parseCSV(text) {
  const firstLine = text.split(/\r?\n/, 1)[0];
  const cnt = (ch) => firstLine.split(ch).length - 1;
  const delim = [",", ";", "\t"].sort((a, b) => cnt(b) - cnt(a))[0];
  const rows = [];
  let row = [], cur = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c;
    } else if (c === '"' && cur === "") q = true;
    else if (c === delim) { row.push(cur); cur = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cur); cur = "";
      if (row.some((x) => x.trim() !== "")) rows.push(row);
      row = [];
    } else cur += c;
  }
  row.push(cur);
  if (row.some((x) => x.trim() !== "")) rows.push(row);
  return rows;
}

// ---------- Inventory CSV import ----------
document.getElementById("importItemsInput").onchange = (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file || !isManager() || serverBulkBlocked()) return;
  const reader = new FileReader();
  reader.onload = () => {
    const rows = parseCSV(String(reader.result).replace(/^\uFEFF/, ""));
    if (rows.length < 2) return alert("No data rows found.");
    const head = rows[0].map((h) => h.trim().toLowerCase().replace(/[^a-z]/g, ""));
    const col = (...n) => head.findIndex((h) => n.includes(h));
    const ci = { sku: col("sku", "itemnumber", "itemcode", "code"), barcode: col("barcode", "upc", "ean"), name: col("name", "itemname", "description", "item"),
      category: col("category", "departmentname", "dept", "department"), stock: col("onhand", "stock", "qty", "qty1", "quantity"), cost: col("cost", "averageunitcost"), price: col("price", "regularprice", "sellprice", "retail"),
      unit: col("unit", "uom", "soldby", "baseunitofmeasure"), desc: col("itemdescription", "longdescription", "desc"), alt: col("alt", "alu", "altcode", "alternate", "alternatelookup", "altlookup"), tax: col("tax", "taxcode", "taxable"), track: col("track", "trackstock", "tracked") };
    if (ci.sku < 0 || ci.name < 0 || ci.price < 0) return alert("The first row must be headers including SKU, Name and Price. Optional: Barcode, Category, OnHand, Cost.");
    const good = new Map(), bad = [];
    rows.slice(1).forEach((r, n) => {
      const get = (k) => String(r[ci[k]] ?? "").trim();
      const num = (k) => Number(get(k).replace(/[$,]/g, "") || 0);
      const p = { sku: get("sku"), name: get("name"), price: num("price") };
      if (ci.barcode >= 0) p.barcode = get("barcode");
      if (ci.category >= 0) p.category = get("category") || "General";
      if (ci.stock >= 0) p.stock = Math.max(0, ci.unit >= 0 && get("unit") ? r3(num("stock")) : Math.round(num("stock")));
      if (ci.unit >= 0) p.unit = get("unit");
      if (ci.desc >= 0) p.desc = get("desc");
      if (ci.cost >= 0) p.cost = num("cost");
      if (ci.alt >= 0) p.alt = get("alt");
      p.exempt = false; // every item carries VAT
      if (ci.track >= 0) p.noTrack = /^(no|n|false|0)$/i.test(get("track"));
      const nums = [p.price, p.stock ?? 0, p.cost ?? 0];
      if (!p.sku || !p.name || nums.some((x) => !Number.isFinite(x) || x < 0) || (!(ci.unit >= 0 && get("unit")) && !Number.isInteger(p.stock ?? 0))) bad.push(n + 2);
      else good.set(p.sku, p);
    });
    if (!good.size) return alert("No valid rows to import.");
    const have = new Set(state.products.map((p) => p.sku));
    const adds = [...good.keys()].filter((s) => !have.has(s)).length;
    if (!confirm(`Import ${good.size} items (${adds} new, ${good.size - adds} updated)?${bad.length ? `\n${bad.length} bad rows skipped (rows ${bad.slice(0, 10).join(", ")}).` : ""}`)) return;
    if (have.size > 100 && adds > have.size * 0.25 && !confirm(`Warning: ${adds} of these items are NEW, but you already have ${have.size} items. If you meant to update existing items, the SKU column in this file does not match your current SKUs (for example an ST prefix, or leading zeros lost in Excel). Importing would create duplicates with 0 stock.\n\nOK = import anyway. Cancel = stop.`)) return;
    const wipe = confirm("Also DELETE every item that is not in this file?\nOK = delete the others (use this to clear the sample items).\nCancel = keep them.");
    const merged = wipe ? [] : state.products.map((p) => ({ ...p }));
    good.forEach((p) => {
      const i = merged.findIndex((x) => x.sku === p.sku);
      if (i >= 0) merged[i] = { ...merged[i], ...p };
      else merged.push({ barcode: "", category: "General", stock: 0, cost: 0, ...p });
    });
    const seen = new Map();
    for (const p of merged) {
      if (!p.barcode) continue;
      if (seen.has(p.barcode)) return alert(`Barcode ${p.barcode} is on both ${seen.get(p.barcode)} and ${p.sku}. Fix the file and try again. Nothing was changed.`);
      seen.set(p.barcode, p.sku);
    }
    state.products = merged;
    audit("inventory import", `${good.size} items, ${wipe ? "others deleted" : "others kept"}`);
    renderCategories(); renderProducts(); renderInventory();
  };
  { const h0 = reader.onload; reader.onload = () => { try { h0(); } catch (err) { alert("Import failed: " + err.message + "\nNothing was changed."); console.error(err); } }; reader.readAsText(file); }
};

// ---------- Partial returns ----------
function returnedQty(sale, sku) {
  return (sale.returns || []).reduce((n, r) => n + r.lines.filter((l) => l.sku === sku && !l.extra).reduce((a, l) => a + l.qty, 0), 0);
}
// What items added to earlier returns (not on the receipt) refunded: that money is not part of this sale's refund.
function extrasPaid(sale) {
  let ex = 0, vat = 0, inc = 0;
  (sale.returns || []).forEach((r) => r.lines.filter((l) => l.extra).forEach((l) => { const a = lineAmounts({ price: l.price, qty: l.qty, exempt: l.exempt, taxClass: l.taxClass }); ex += a.exVat; vat += a.vat; inc += a.incVat; }));
  return { exVat: r2(ex), vat: r2(vat), refund: r2(inc) };
}
function refundFor(sale, picks, extras = []) {
  let base = { exVat: 0, vat: 0, refund: 0 };
  if (picks.length) {
    const xp = extrasPaid(sale);
    const priorEx = r2((sale.returns || []).reduce((a, r) => a + r.exVat, 0) - xp.exVat);
    const priorVat = r2((sale.returns || []).reduce((a, r) => a + r.vat, 0) - xp.vat);
    const priorRef = r2((sale.returns || []).reduce((a, r) => a + r.refund, 0) - xp.refund);
    const finishes = sale.items.every((i) => returnedQty(sale, i.sku) + (picks.find((p) => p.line.sku === i.sku)?.qty || 0) >= i.qty);
    if (finishes) base = { exVat: r2(netEx(sale) - priorEx), vat: r2(netVat(sale) - priorVat), refund: r2(sale.total - priorRef) };
    else {
      const gross = sale.subtotal + sale.vat;
      const ratio = gross > 0 ? sale.total / gross : 1;
      let ex = 0, vat = 0, inc = 0;
      picks.forEach(({ line, qty }) => { const a = lineAmounts({ price: line.price, qty, exempt: line.exempt, taxClass: line.taxClass }); ex += a.exVat; vat += a.vat; inc += a.incVat; });
      base = { exVat: r2(ex * ratio), vat: r2(vat * ratio), refund: Math.min(r2(inc * ratio), r2(sale.total - priorRef)) };
    }
  }
  // Items added to the return that are not on the original receipt: refunded at the price shown, no sale discount applied.
  let xe = 0, xv = 0, xi = 0;
  extras.forEach((x) => { const a = lineAmounts({ price: x.price, qty: x.qty, exempt: x.exempt, taxClass: x.taxClass }); xe += a.exVat; xv += a.vat; xi += a.incVat; });
  return { exVat: r2(base.exVat + xe), vat: r2(base.vat + xv), refund: r2(base.refund + xi) };
}
function returnForm(sale) {
  const lines = sale.items.map((i) => ({ ...i, left: r3(i.qty - returnedQty(sale, i.sku)) })).filter((i) => i.left > 0);
  if (!lines.length && !USE_SERVER) return alert("Everything on this sale has already been returned.");
  const extras = []; // items the customer brings back that are not on this receipt
  openModal(`
    <h3>Return items from ${esc(sale.receiptNo)}</h3>
    <p class="hint">${esc(sale.customerName)} &middot; ${esc(new Date(sale.at).toLocaleDateString("en-BS"))} &middot; $${money(sale.total)} paid by ${esc(describePay(sale))}</p>
    <form class="stack-form" id="retForm">
      ${lines.length ? lines.map((l, i) => `<label>${esc(l.name)} (sold ${l.qty}, can return ${r3(l.left)})<input type="number" name="q${i}" min="0" max="${l.left}" step="${l.unit || !Number.isInteger(l.qty) ? "any" : "1"}" value="0"></label>`).join("") : `<p class="hint">Everything on this receipt has already been returned.</p>`}
      ${USE_SERVER ? `<label>Add an item that is not on this receipt<input type="search" id="retAddSearch" placeholder="Type a name, SKU or scan a barcode" autocomplete="off"></label>
      <div id="retAddResults"></div>
      <div id="retExtras"></div>` : ""}
      <div class="change-due" id="retPreview">Refund $0.00</div>
      <p class="hint">Refund goes back the way it was paid (${esc(describePay(sale))}). Items return to stock.</p>
      ${sale.customerId && sale.customerId !== "c1" && !paymentsOf(sale).some((x) => x.method === "Account") ? `<label class="inline"><input type="checkbox" name="toCredit"> Keep the refund as store credit for ${esc(sale.customerName)} instead of paying it back</label>` : ""}
      <div class="modal-actions">
        <button type="button" class="ghost" id="modalCancel">Cancel</button>
        ${USE_SERVER ? `<button type="button" class="ghost" id="retExchange" title="Use the refund as credit toward other items">Exchange</button>` : ""}
        <button class="primary" type="submit">Refund</button>
      </div>
    </form>`);
  document.getElementById("modalCancel").onclick = closeModal;
  const form = document.getElementById("retForm");
  const isFrac = (l) => !!l.unit || !Number.isInteger(l.qty);
  const picks = () => lines.map((l, i) => ({ line: l, qty: Math.min(l.left, Math.max(0, isFrac(l) ? r3(Number(form.elements["q" + i].value) || 0) : Math.floor(Number(form.elements["q" + i].value) || 0))) })).filter((p) => p.qty > 0);
  const goodExtras = () => extras.filter((x) => x.qty > 0 && x.price >= 0);
  const preview = () => { const pk = picks(), ex = goodExtras(); document.getElementById("retPreview").textContent = `Refund $${money(pk.length || ex.length ? refundFor(sale, pk, ex).refund : 0)}`; };
  const drawExtras = () => {
    document.getElementById("retExtras").innerHTML = extras.map((x, i) => `
      <div class="ret-extra" style="display:grid;grid-template-columns:1fr 70px 90px auto;gap:6px;align-items:end;margin:6px 0">
        <div><strong>${esc(x.name)}</strong><br><span class="sku">${esc(x.sku)} &middot; not on receipt</span></div>
        <label>Qty<input type="number" data-xq="${i}" min="0" step="${x.unit ? "any" : "1"}" value="${x.qty}"></label>
        <label>Price<input type="number" data-xp="${i}" min="0" step="0.01" value="${money(x.price)}"></label>
        <button type="button" class="link-btn danger" data-xdel="${i}">Remove</button>
      </div>`).join("");
    preview();
  };
  const res = document.getElementById("retAddResults"), box = document.getElementById("retAddSearch");
  if (box) {
  box.oninput = () => {
    const q = box.value.trim();
    if (!q) { res.innerHTML = ""; return; }
    const hits = state.products.filter((p) => tokensMatch(productText(p), q)).slice(0, 8);
    res.innerHTML = hits.map((p) => `<div><button type="button" class="link-btn" data-xadd="${esc(p.sku)}">+ ${esc(p.name)}</button> <span class="sku">${esc(p.sku)} &middot; $${money(p.price)}</span></div>`).join("") || `<p class="hint">No items match.</p>`;
  };
  box.onkeydown = (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const q = box.value.trim();
    const exact = q && state.products.find((p) => p.sku === q || (p.barcode && p.barcode === q));
    const only = !exact && q ? state.products.filter((p) => tokensMatch(productText(p), q)) : [];
    const hit = exact || (only.length === 1 ? only[0] : null);
    if (hit) addExtra(hit);
  };
  const addExtra = (p) => {
    const ex = extras.find((x) => x.sku === p.sku);
    if (ex) ex.qty = r3(ex.qty + 1);
    else extras.push({ sku: p.sku, name: p.name, price: Number(p.price) || 0, qty: 1, exempt: !!p.exempt, taxClass: productTaxClass(p), unit: p.unit || "", cost: p.cost || 0, cat: p.category });
    box.value = ""; res.innerHTML = "";
    drawExtras(); box.focus();
  };
  res.addEventListener("click", (e) => {
    const sku = e.target.closest("[data-xadd]")?.dataset.xadd;
    const p = sku && state.products.find((x) => x.sku === sku);
    if (p) addExtra(p);
  });
  document.getElementById("retExtras").addEventListener("click", (e) => {
    const i = e.target.closest("[data-xdel]")?.dataset.xdel;
    if (i !== undefined) { extras.splice(Number(i), 1); drawExtras(); }
  });
  document.getElementById("retExtras").addEventListener("input", (e) => {
    const t = e.target;
    if (t.dataset.xq !== undefined) { const x = extras[Number(t.dataset.xq)]; x.qty = x.unit ? r3(Number(t.value) || 0) : Math.floor(Number(t.value) || 0); }
    if (t.dataset.xp !== undefined) extras[Number(t.dataset.xp)].price = Math.max(0, Number(t.value) || 0);
    preview();
  });
  }
  form.addEventListener("input", (e) => { if (!e.target.closest("#retExtras")) preview(); });
  if (document.getElementById("retExchange")) document.getElementById("retExchange").onclick = () => {
    const pk = picks(), ex = goodExtras();
    if (!pk.length && !ex.length) return alert("Enter a quantity to return, or add an item, then click Exchange.");
    if (paymentsOf(sale).some((x) => x.method === "Account")) return alert("This sale was charged to a customer account. Use Refund (or store credit) and then ring up the new items as a normal sale.");
    if (!currentShift()) { closeModal(); switchView("drawer"); return alert("Open the cash drawer first, then start the exchange again."); }
    if (cart.items.length && !confirm("The register has items on it. Clear them and start the exchange?")) return;
    resetCart();
    const ref = refundFor(sale, pk, ex);
    cart.exchange = { receiptNo: sale.receiptNo, picks: pk.map((p) => ({ sku: p.line.sku, qty: p.qty })), extras: ex.map((x) => ({ ...x })), reason: "", credit: ref.refund };
    if (sale.customerId && state.customers.some((c) => c.id === sale.customerId)) cart.customerId = sale.customerId;
    cart.bin = sale.bin || ""; els.customerBin.value = cart.bin;
    closeModal(); switchView("register"); renderCart(); els.skuSearch.focus();
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    const pk = picks(), ex = goodExtras();
    if (!pk.length && !ex.length) return alert("Enter a quantity to return, or add an item.");
    const toCredit = !!(form.elements.toCredit && form.elements.toCredit.checked);
    if (USE_SERVER) { serverReturn(sale, pk, "", toCredit ? "credit" : undefined, ex); return; }
    const ref = refundFor(sale, pk);
    const ret = { id: `R${Date.now()}`, at: new Date().toISOString(), by: session.name, reason: "",
      lines: pk.map((p) => ({ sku: p.line.sku, name: p.line.name, price: p.line.price, qty: p.qty, exempt: !!p.line.exempt, taxClass: p.line.taxClass })), ...ref, pay: splitRefund(sale, ref.refund) };
    (sale.returns = sale.returns || []).push(ret);
    ret.lines.forEach((l) => { const p = state.products.find((x) => x.sku === l.sku); if (p && !p.noTrack) p.stock = r3(p.stock + l.qty); });
    audit("return", `${sale.receiptNo} refund $${money(ref.refund)}`);
    saveState(); closeModal(); renderSales(); renderProducts();
    els.printRoot.innerHTML = refundReceiptHTML(sale, ret);
    window.print();
  };
  if (box) box.focus();
}
// Register > Return: pull up the sale by receipt number, customer or item, then return from it.
function returnLookup() {
  openModal(`
    <h3>Customer return</h3>
    <label>Find the sale<input type="search" id="retFind" placeholder="Receipt no., customer name, held name or item" autocomplete="off"></label>
    <div id="retFindList" class="table-wrap"></div>
    <div class="modal-actions"><button type="button" class="ghost" id="modalCancel">Cancel</button></div>`);
  document.getElementById("modalCancel").onclick = closeModal;
  const inp = document.getElementById("retFind"), list = document.getElementById("retFindList");
  const draw = () => {
    const words = inp.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const rows = [...state.sales].reverse().filter((s) => !s.voided && words.every((w) => `${s.receiptNo} ${s.customerName} ${s.heldName || ""} ${s.bin || ""} ${s.items.map((i) => `${i.sku} ${i.name}`).join(" ")}`.toLowerCase().includes(w))).slice(0, 15);
    list.innerHTML = rows.length ? `<table class="data-table"><tbody>${rows.map((s) => `<tr><td>${esc(s.receiptNo)}</td><td>${esc(new Date(s.at).toLocaleDateString("en-BS"))}</td><td>${esc(s.customerName)}${s.heldName && s.heldName !== s.customerName ? ` <span class="sku">(held as ${esc(s.heldName)})</span>` : ""}</td><td class="num">$${money(s.total)}</td><td><button type="button" class="link-btn" data-pick="${esc(s.receiptNo)}">Select</button></td></tr>`).join("")}</tbody></table>` : `<p class="hint">${state.sales.length ? "No sales match." : "No sales yet."}</p>`;
  };
  inp.oninput = draw;
  list.addEventListener("click", (e) => {
    const no = e.target.closest("[data-pick]")?.dataset.pick;
    const s = no && state.sales.find((x) => x.receiptNo === no);
    if (s) { closeModal(); returnForm(s); }
  });
  draw(); inp.focus();
  if (USE_SERVER && typeof refreshSales === "function") refreshSales().then(draw).catch(() => {});
}
function refundReceiptHTML(sale, ret) {
  const row = (a, b) => `<div class="row"><span>${a}</span><span>${b}</span></div>`;
  const st = sale.store;
  return `<article class="receipt">
    <div class="center store">${esc(st.storeName)}</div>
    <div class="center">${esc(st.addr1)}</div><div class="center">${esc(st.addr2)}</div><div class="center">${esc(st.phone)}</div>
    ${st.vatNo ? `<div class="center tiny">VAT Reg. No. ${esc(st.vatNo)}</div>` : ""}
    <hr class="dash" />
    <div class="center bold">REFUND / CREDIT NOTE</div>
    ${row("Original receipt", esc(sale.receiptNo))}${row("Refund date", esc(new Date(ret.at).toLocaleString("en-BS")))}
    ${row("Processed by", esc(ret.by))}${row("Customer", esc(sale.customerName))}
    <hr class="dash" />
    ${ret.lines.map((l) => row(`${l.qty} x ${esc(l.name)}${l.extra ? " (not on receipt)" : ""}`, "$" + money(lineAmounts({ qty: l.qty, price: l.price, exempt: l.exempt, taxClass: l.taxClass }).incVat))).join("")}
    <hr class="dash" />
    ${row("Refund ex VAT", "$" + money(ret.exVat))}${row("VAT refunded", "$" + money(ret.vat))}
    <div class="row bold"><span>REFUND TOTAL BSD</span><span>$${money(ret.refund)}</span></div>
    ${(ret.pay || splitRefund(sale, ret.refund)).map((p) => row(p.method === "Account" ? "Credited to customer account" : p.method === "Exchange credit" ? "Applied to exchange sale " + esc(ret.exchangeFor || "") : "Refund via " + esc(p.method), "$" + money(p.amount))).join("")}
    ${ret.reason ? `<div class="tiny">Reason: ${esc(ret.reason)}</div>` : ""}
    <div class="tiny">Customer signature: ______________________</div>
  </article>`;
}
document.getElementById("salesBody").addEventListener("click", (e) => {
  const no = e.target.closest("[data-return]")?.dataset.return;
  if (!no || !isManager()) return;
  const s = state.sales.find((x) => x.receiptNo === no);
  if (s && !s.voided) returnForm(s);
});

// ---------- Barcode labels ----------
const C128 = ["212222","222122","222221","121223","121322","131222","122213","122312","132212","221213","221312","231212","112232","122132","122231","113222","123122","123221","223211","221132","221231","213212","223112","312131","311222","321122","321221","312212","322112","322211","212123","212321","232121","111323","131123","131321","112313","132113","132311","211313","231113","231311","112133","112331","132131","113123","113321","133121","313121","211331","231131","213113","213311","213131","311123","311321","331121","312113","312311","332111","314111","221411","431111","111224","111422","121124","121421","141122","141221","112214","112412","122114","122411","142112","142211","241211","221114","413111","241112","134111","111242","121142","121241","114212","124112","124211","411212","421112","421211","212141","214121","412121","111143","111341","131141","114113","114311","411113","411311","113141","114131","311141","411131","211412","211214","211232","2331112"];
function code128SVG(text) {
  const vals = [104];
  let sum = 104, pos = 0;
  for (const ch of String(text)) {
    const v = ch.charCodeAt(0) - 32;
    if (v < 0 || v > 94) continue;
    pos++; vals.push(v); sum += v * pos;
  }
  vals.push(sum % 103, 106);
  let x = 10, bars = "";
  vals.forEach((v) => {
    const pat = C128[v];
    for (let i = 0; i < pat.length; i++) {
      const w = Number(pat[i]);
      if (i % 2 === 0) bars += `<rect x="${x}" y="0" width="${w}" height="40"/>`;
      x += w;
    }
  });
  return `<svg class="bars" viewBox="0 0 ${x + 10} 40" preserveAspectRatio="none" shape-rendering="crispEdges" fill="#000">${bars}</svg>`;
}
const labelSel = new Map();
function renderLabels() {
  const q = document.getElementById("labelSearch").value.trim().toLowerCase();
  const all = state.products.filter((p) => tokensMatch(productText(p), q));
  const rows = all.slice(0, 250);
  document.getElementById("labelsBody").innerHTML = rows.map((p) => `<tr>
    <td><input type="checkbox" data-lsel="${esc(p.sku)}" ${labelSel.has(p.sku) ? "checked" : ""}></td>
    <td>${esc(p.sku)}</td><td>${esc(p.name)}</td><td>${esc(p.barcode || p.sku)}</td><td>$${money(p.price)}</td>
    <td><input class="copies" type="number" min="1" max="99" value="${labelSel.get(p.sku) || 1}" data-lcopies="${esc(p.sku)}"></td></tr>`).join("");
}
document.getElementById("labelsBody").addEventListener("change", (e) => {
  const t = e.target;
  const copies = (sku) => Math.min(99, Math.max(1, Math.floor(Number(document.querySelector(`[data-lcopies="${CSS.escape(sku)}"]`).value) || 1)));
  if (t.dataset.lsel) { if (t.checked) labelSel.set(t.dataset.lsel, copies(t.dataset.lsel)); else labelSel.delete(t.dataset.lsel); }
  if (t.dataset.lcopies && labelSel.has(t.dataset.lcopies)) labelSel.set(t.dataset.lcopies, copies(t.dataset.lcopies));
});
document.getElementById("labelSearch").oninput = renderLabels;
document.getElementById("labelAllBtn").onclick = () => {
  const q = document.getElementById("labelSearch").value.trim().toLowerCase();
  state.products.filter((p) => tokensMatch(productText(p), q)).slice(0, 500).forEach((p) => labelSel.set(p.sku, 1));
  renderLabels();
};
document.getElementById("labelClearBtn").onclick = () => { labelSel.clear(); renderLabels(); };
document.getElementById("labelStockBtn").onclick = () => {
  labelSel.forEach((_, sku) => { const p = state.products.find((x) => x.sku === sku); if (p) labelSel.set(sku, Math.min(99, Math.max(1, p.stock))); });
  renderLabels();
};
document.getElementById("printLabelsBtn").onclick = () => {
  const items = [...labelSel].map(([sku, n]) => ({ p: state.products.find((x) => x.sku === sku), n })).filter((x) => x.p);
  if (!items.length) return alert("Tick at least one item.");
  const sheet = document.getElementById("labelLayout").value === "sheet";
  const incl = document.getElementById("labelVat").checked;
  const html = items.map(({ p, n }) => {
    const price = incl ? lineAmounts({ qty: 1, price: p.price, exempt: p.exempt, taxClass: p.taxClass }).incVat : p.price;
    return `<div class="label"><div class="l-store">${esc(state.settings.storeName)}</div><div class="l-name">${esc(p.name)}</div>
      <div class="l-price">$${money(price)} <small>${incl ? "incl. VAT" : "+ VAT"}</small></div>${code128SVG(p.barcode || p.sku)}<div class="l-code">${esc(p.barcode || p.sku)}</div></div>`.repeat(n);
  }).join("");
  els.printRoot.innerHTML = `<div class="labels ${sheet ? "sheet" : "roll"}">${html}</div>`;
  document.getElementById("pageStyle").textContent = sheet ? "@page{size:letter;margin:.3in}" : "@page{size:3in auto;margin:.12in}";
  document.documentElement.classList.toggle("sheet-print", sheet);
  audit("labels printed", `${items.reduce((a, x) => a + x.n, 0)} labels`);
  window.print();
};
window.addEventListener("afterprint", () => { document.documentElement.classList.remove("sheet-print"); document.getElementById("pageStyle").textContent = ""; });

// ---------- Data folder on this PC (File System Access API) ----------
const FOLDER_FILE = "pos-data.json";
const KEEP_BACKUPS = 60;

function idbOpen() {
  return new Promise((res, rej) => {
    const r = indexedDB.open("posFolder", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("h");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idbGet(k) {
  const db = await idbOpen();
  return new Promise((res, rej) => { const q = db.transaction("h").objectStore("h").get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
}
async function idbSet(k, v) {
  const db = await idbOpen();
  return new Promise((res, rej) => { const tx = db.transaction("h", "readwrite"); tx.objectStore("h").put(v, k); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
}
async function idbDel(k) {
  const db = await idbOpen();
  return new Promise((res, rej) => { const tx = db.transaction("h", "readwrite"); tx.objectStore("h").delete(k); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
}

function updateFolderNote() {
  const labels = {
    unsupported: "Folder saving needs Chrome or Edge",
    none: "No PC data folder set",
    "needs-permission": "Click to reconnect data folder",
    error: "Folder save FAILED. Click for details",
    ready: dirHandle ? `Saving to folder: ${dirHandle.name}` : ""
  };
  const btn = document.getElementById("folderBtn");
  if (btn) { btn.textContent = labels[folderStatus]; btn.classList.toggle("warn", folderStatus !== "ready"); }
  const t = document.getElementById("folderStatusText");
  if (t) t.textContent = folderStatus === "ready" ? `Connected: ${dirHandle.name}. Data saves to ${FOLDER_FILE}, with a dated copy each day in a "backups" folder.`
    : (folderError || labels[folderStatus]);
}

function scheduleFileWrite() {
  if (!dirHandle || folderStatus !== "ready" || !folderChecked) return;
  clearTimeout(writeTimer);
  writeTimer = setTimeout(writeFolder, 400);
}
async function writeFile(dir, name, text) {
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(text);
  await w.close();
}
async function writeFolder() {
  await writePrimary();
  await writeSecondary();
}
async function writePrimary() {
  if (!dirHandle || folderStatus !== "ready" || !folderChecked) return;
  try {
    const json = JSON.stringify(snapshotState(), null, 1);
    await writeFile(dirHandle, FOLDER_FILE, json);
    const day = new Date().toLocaleDateString("en-CA");
    if (lastFolderBackupDay !== day) {
      lastFolderBackupDay = day;
      const bdir = await dirHandle.getDirectoryHandle("backups", { create: true });
      await writeFile(bdir, `pos-backup-${day}.json`, json);
      const names = [];
      for await (const [n] of bdir.entries()) if (/^pos-backup-.*\.json$/.test(n)) names.push(n);
      names.sort();
      for (const n of names.slice(0, Math.max(0, names.length - KEEP_BACKUPS))) await bdir.removeEntry(n);
      state.lastBackupAt = Date.now();
      localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshotState()));
      updateBackupNote();
    }
    folderError = "";
  } catch (err) {
    folderStatus = "error";
    folderError = `Could not write to the data folder (${err.name}). Check the folder still exists and the disk isn't full, then reconnect.`;
    console.warn(err);
  }
  updateFolderNote();
}

async function readFolderData() {
  try {
    const fh = await dirHandle.getFileHandle(FOLDER_FILE);
    const text = await (await fh.getFile()).text();
    const data = JSON.parse(text);
    if (!Array.isArray(data.products) || !Array.isArray(data.sales) || !data.settings) return null;
    return { text, data };
  } catch (err) {
    return null;
  }
}
async function loadFromFolder(text) {
  localStorage.setItem(STORAGE_KEY, text);
  location.reload();
}
async function checkFolderNewer() {
  const f = await readFolderData();
  if (f) {
    const local = startupCheckPending ? bootSavedAt : (JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}").savedAt || 0);
    if ((f.data.savedAt || 0) > local + 2000) {
      const when = new Date(f.data.savedAt).toLocaleString("en-BS");
      if (confirm(`The data folder has newer data (saved ${when}, ${f.data.sales.length} sales) than this browser.

OK = load the folder's data.
Cancel = keep this browser's data and overwrite the folder.`)) return loadFromFolder(f.text);
      try {
        const bdir = await dirHandle.getDirectoryHandle("backups", { create: true });
        await writeFile(bdir, `pos-before-overwrite-${Date.now()}.json`, f.text);
      } catch (err) { console.warn(err); }
    }
  }
  folderChecked = true;
  startupCheckPending = false;
  writeFolder();
}

async function initFolder() {
  if (!window.showDirectoryPicker) { folderStatus = "unsupported"; updateFolderNote(); return; }
  try {
    const h = await idbGet("dir");
    if (h) {
      dirHandle = h;
      const perm = await h.queryPermission({ mode: "readwrite" });
      folderStatus = perm === "granted" ? "ready" : "needs-permission";
      if (folderStatus === "ready") await checkFolderNewer();
    }
  } catch (err) { console.warn(err); }
  updateFolderNote();
}
async function reconnectFolder() {
  try {
    if (!dirHandle) return connectFolder();
    const perm = await dirHandle.requestPermission({ mode: "readwrite" });
    folderStatus = perm === "granted" ? "ready" : "needs-permission";
    folderError = "";
    updateFolderNote();
    if (folderStatus === "ready") await checkFolderNewer();
  } catch (err) { console.warn(err); }
}
async function connectFolder() {
  if (!window.showDirectoryPicker) return alert("Saving to a PC folder needs Google Chrome or Microsoft Edge.");
  try {
    const h = await window.showDirectoryPicker({ mode: "readwrite", id: "pos-data" });
    dirHandle = h;
    folderStatus = "ready";
    folderError = "";
    const f = await readFolderData();
    if (f) {
      const when = new Date(f.data.savedAt || 0).toLocaleString("en-BS");
      if (confirm(`This folder already has POS data (saved ${when}, ${f.data.sales.length} sales).\n\nOK = load it and replace this browser's data.\nCancel = keep this browser's data.`)) {
        await idbSet("dir", h);
        return loadFromFolder(f.text);
      }
      if (!confirm("Overwrite the data in that folder with this browser's data?")) { dirHandle = null; folderStatus = "none"; updateFolderNote(); return; }
    }
    await idbSet("dir", h);
    folderChecked = true;
    startupCheckPending = false;
    audit("data folder connected", h.name);
    await writeFolder();
  } catch (err) {
    if (err.name !== "AbortError") alert(`Could not use that folder: ${err.message}`);
  }
  updateFolderNote();
}

document.getElementById("folderBtn").onclick = () => {
  if (folderStatus === "error") alert(folderError);
  if (folderStatus === "needs-permission" || folderStatus === "error") reconnectFolder();
  else if (folderStatus === "none") { if (isManager()) connectFolder(); else alert("Ask a manager to set the data folder in Settings."); }
};
document.getElementById("chooseFolderBtn").onclick = connectFolder;
document.getElementById("saveNowBtn").onclick = async () => {
  if (folderStatus !== "ready") return alert("Connect a data folder first.");
  lastFolderBackupDay = "";
  await writeFolder();
  alert(folderStatus === "ready" ? "Saved." : folderError);
};
document.getElementById("disconnectFolderBtn").onclick = async () => {
  if (!dirHandle || !confirm("Stop saving to the data folder? Files already there stay.")) return;
  await idbDel("dir");
  audit("data folder disconnected", dirHandle.name);
  dirHandle = null; folderStatus = "none"; folderError = "";
  updateFolderNote();
};
window.addEventListener("beforeunload", () => { if (writeTimer) { clearTimeout(writeTimer); writeFolder(); } });
// ---------- Second backup folder (single-computer mode only) ----------
// A second copy of every save (plus a dated copy each day) goes to a different folder, ideally a USB stick or another drive.
// In server mode the server makes and copies its own backups (server/backup.js), so none of this runs there.
async function sameOrNested(x, y) {
  try {
    if (await x.isSameEntry(y)) return true;
    if (await x.resolve(y)) return true;
    if (await y.resolve(x)) return true;
  } catch (e) { /* treat as different */ }
  return false;
}

function updateFolder2Note() {
  const labels = {
    unsupported: "Backup folder needs Chrome or Edge",
    none: "NO BACKUP FOLDER SET",
    "needs-permission": "Click to reconnect backup folder",
    error: "Backup folder save FAILED. Click for details",
    ready: dirHandle2 ? `Backup copy: ${dirHandle2.name}` : ""
  };
  const btn = document.getElementById("folder2Btn");
  if (btn) { btn.textContent = labels[folder2Status]; btn.classList.toggle("warn", folder2Status !== "ready"); }
  const t = document.getElementById("folder2StatusText");
  if (t) t.textContent = folder2Status === "ready" ? `Connected: ${dirHandle2.name}. Every save is copied here, with a dated copy each day in a "backups" folder.`
    : (folder2Error || labels[folder2Status]);
}

async function writeSecondary() {
  if (USE_SERVER || !dirHandle2 || folder2Status !== "ready" || !folderChecked) return;
  try {
    const json = JSON.stringify(snapshotState(), null, 1);
    await writeFile(dirHandle2, FOLDER_FILE, json);
    const day = new Date().toLocaleDateString("en-CA");
    if (lastFolder2Day !== day) {
      lastFolder2Day = day;
      const bdir = await dirHandle2.getDirectoryHandle("backups", { create: true });
      await writeFile(bdir, `pos-backup-${day}.json`, json);
      const names = [];
      for await (const [n] of bdir.entries()) if (/^pos-backup-.*\.json$/.test(n)) names.push(n);
      names.sort();
      for (const n of names.slice(0, Math.max(0, names.length - KEEP_BACKUPS))) await bdir.removeEntry(n);
    }
    folder2Error = "";
  } catch (err) {
    folder2Status = "error";
    folder2Error = `Could not write to the backup folder (${err.name}). Is the USB stick or drive plugged in and not full? Reconnect it, then click here.`;
    console.warn(err);
  }
  updateFolder2Note();
}

async function initFolder2() {
  if (!window.showDirectoryPicker) { folder2Status = "unsupported"; updateFolder2Note(); return; }
  try {
    const h = await idbGet("dir2");
    if (h) {
      dirHandle2 = h;
      const perm = await h.queryPermission({ mode: "readwrite" });
      folder2Status = perm === "granted" ? "ready" : "needs-permission";
      if (folder2Status === "ready") await writeSecondary();
    }
  } catch (err) { console.warn(err); }
  updateFolder2Note();
}

async function reconnectFolder2() {
  try {
    if (!dirHandle2) return connectFolder2();
    const perm = await dirHandle2.requestPermission({ mode: "readwrite" });
    folder2Status = perm === "granted" ? "ready" : "needs-permission";
    folder2Error = "";
    updateFolder2Note();
    if (folder2Status === "ready") { lastFolder2Day = ""; await writeSecondary(); }
  } catch (err) { console.warn(err); }
  updateFolder2Note();
}

async function connectFolder2() {
  if (!window.showDirectoryPicker) return alert("Saving to a PC folder needs Google Chrome or Microsoft Edge.");
  if (!dirHandle || folderStatus !== "ready") return alert("Connect the main data folder first, then choose the backup folder.");
  try {
    const h = await window.showDirectoryPicker({ mode: "readwrite", id: "pos-backup" });
    if (await sameOrNested(dirHandle, h)) return alert("The backup folder must be a different folder from the main data folder, and not inside it. Choose a USB stick, another drive, or a synced cloud folder.");
    let old = null;
    try { const fh = await h.getFileHandle(FOLDER_FILE); old = await (await fh.getFile()).text(); } catch (e) { /* empty folder */ }
    if (old) {
      let when = "";
      try { const d = JSON.parse(old); when = ` (saved ${new Date(d.savedAt || 0).toLocaleString("en-BS")}, ${(d.sales || []).length} sales)`; } catch (e) { /* not json */ }
      if (!confirm(`That folder already has POS data${when}.\n\nOK = keep a copy of it in a "backups" folder there, then use the folder for backups.\nCancel = choose a different folder.`)) return;
      const bdir = await h.getDirectoryHandle("backups", { create: true });
      await writeFile(bdir, `pos-before-overwrite-${Date.now()}.json`, old);
    }
    dirHandle2 = h;
    folder2Status = "ready";
    folder2Error = "";
    await idbSet("dir2", h);
    lastFolder2Day = "";
    audit("backup folder connected", h.name);
    await writeSecondary();
  } catch (err) {
    if (err.name !== "AbortError") alert(`Could not use that folder: ${err.message}`);
  }
  updateFolder2Note();
}

function managerPinOk(pin) {
  return state.users.some((u) => u.role === "manager" && u.hash && hashPin(String(pin), u.salt) === u.hash);
}

// Blocks the till on start until BOTH folders are connected. A manager PIN can skip it for this session only (it is logged and asked again next start).
async function enforceBackupGate() {
  if (USE_SERVER || !window.showDirectoryPicker) return;
  let gate = document.getElementById("backupGate");
  const ok = folderStatus === "ready" && folder2Status === "ready";
  if (ok || gateSkipped) { if (gate) gate.remove(); return; }
  if (!gate) {
    gate = document.createElement("div");
    gate.id = "backupGate";
    gate.style.cssText = "position:fixed;inset:0;z-index:99999;background:rgba(15,23,42,.96);display:flex;align-items:center;justify-content:center;padding:20px;font-family:inherit";
    document.body.appendChild(gate);
  }
  const step = (n, title, st, hint, btn) => `<div style="border:1px solid #cbd5e1;border-radius:10px;padding:12px 14px;margin:10px 0;background:#fff;color:#0f172a">
      <div style="font-weight:700">${n}. ${title} ${st === "ready" ? "<span style='color:#15803d'>✓ connected</span>" : "<span style='color:#b91c1c'>✗ not connected</span>"}</div>
      <div style="font-size:13px;margin:4px 0 8px;color:#475569">${hint}</div>${btn}</div>`;
  const b1 = folderStatus === "ready" ? "" : `<button type="button" class="primary" id="gateBtn1">${folderStatus === "needs-permission" ? "Reconnect data folder" : "Choose data folder"}</button>`;
  const b2 = folder2Status === "ready" ? "" : `<button type="button" class="primary" id="gateBtn2" ${folderStatus === "ready" ? "" : "disabled"}>${folder2Status === "needs-permission" ? "Reconnect backup folder" : "Choose backup folder"}</button>`;
  gate.innerHTML = `<div style="max-width:520px;width:100%;background:#f8fafc;border-radius:14px;padding:22px;color:#0f172a">
    <h2 style="margin:0 0 6px">Backups must be connected before you start</h2>
    <p style="margin:0 0 6px;font-size:14px;color:#334155">The till keeps two copies of your data so one broken or lost computer never loses the shop's records.</p>
    ${step(1, "Main data folder", folderStatus, "A folder on this PC, for example C:\\POS-Data.", b1)}
    ${step(2, "Backup folder", folder2Status, "A DIFFERENT place: a USB stick, another drive, or a OneDrive/Google Drive folder. Plug it in first.", b2)}
    <p style="margin:14px 0 0;font-size:12px"><button type="button" class="link-btn" id="gateSkip" style="color:#475569;text-decoration:underline">Backup drive not available? Manager PIN to continue without it this time</button></p>
  </div>`;
  const rerun = async () => { await enforceBackupGate(); };
  const g1 = document.getElementById("gateBtn1"), g2 = document.getElementById("gateBtn2");
  if (g1) g1.onclick = async () => { await (folderStatus === "needs-permission" ? reconnectFolder() : connectFolder()); await rerun(); };
  if (g2) g2.onclick = async () => { await (folder2Status === "needs-permission" ? reconnectFolder2() : connectFolder2()); await rerun(); };
  document.getElementById("gateSkip").onclick = () => {
    const pin = prompt("Manager PIN to continue WITHOUT the backup folder (it will be asked again next time the till starts):");
    if (pin === null) return;
    if (!managerPinOk(pin)) return alert("Wrong PIN.");
    gateSkipped = true;
    audit("backup folder requirement skipped", "manager override at start");
    enforceBackupGate();
  };
}

document.getElementById("folder2Btn").onclick = () => {
  if (folder2Status === "error") alert(folder2Error);
  if (folder2Status === "needs-permission" || folder2Status === "error") reconnectFolder2();
  else if (folder2Status === "none") { if (isManager()) connectFolder2(); else alert("Ask a manager to set the backup folder in Settings."); }
};
document.getElementById("chooseFolder2Btn").onclick = connectFolder2;
if (USE_SERVER) {
  // The server looks after its own backups, so the browser-folder backup controls are hidden.
  document.getElementById("folder2Btn").classList.add("hidden");
  document.getElementById("folder2Section").classList.add("hidden");
  // Same for the main data folder: a till on the shop network is opened over plain http, where the browser switches
  // folder saving off (even in Chrome and Edge), so it would only show a confusing "needs Chrome or Edge" message.
  document.getElementById("folderBtn").classList.add("hidden");
  document.getElementById("folderSection").classList.add("hidden");
} else {
  initFolder().then(() => initFolder2().then(enforceBackupGate));
}

// ---------- Customer CSV import / export ----------
document.getElementById("importCustInput").onchange = (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file || !isManager() || serverBulkBlocked()) return;
  const reader = new FileReader();
  reader.onload = () => {
    const rows = parseCSV(String(reader.result).replace(/^\uFEFF/, ""));
    if (rows.length < 2) return alert("No data rows found.");
    const head = rows[0].map((h) => h.trim().toLowerCase().replace(/[^a-z]/g, ""));
    const col = (...n) => head.findIndex((h) => n.includes(h));
    const ci = { name: col("name", "customer", "customername", "fullname"), phone: col("phone", "mobile", "tel", "telephone", "cell"),
      bin: col("bin", "bahamasidentificationnumber", "bahamasid"), notes: col("notes", "note", "comments"), email: col("email"), address: col("address") };
    if (ci.name < 0) return alert("The first row must be headers including Name. Optional: Phone, BIN, Notes, Email, Address.");
    const get = (r, k) => (ci[k] >= 0 ? String(r[ci[k]] ?? "").trim() : "");
    const digits = (s) => s.replace(/\D/g, "");
    const merged = state.customers.map((c) => ({ ...c }));
    let added = 0, updated = 0;
    const bad = [];
    rows.slice(1).forEach((r, n) => {
      const name = get(r, "name");
      const bin = digits(get(r, "bin"));
      if (!name || (bin && bin.length !== 10)) return bad.push(n + 2);
      const extra = [get(r, "notes"), get(r, "email") && `Email: ${get(r, "email")}`, get(r, "address") && `Address: ${get(r, "address")}`].filter(Boolean).join("; ");
      const phone = get(r, "phone");
      const idx = merged.findIndex((c) => (bin && c.bin === bin) || (!bin && c.name.toLowerCase() === name.toLowerCase() && digits(c.phone || "") === digits(phone)));
      if (idx >= 0) {
        const c = merged[idx];
        merged[idx] = { ...c, name, phone: phone || c.phone, bin: bin || c.bin, notes: extra || c.notes };
        updated++;
      } else {
        merged.push({ id: `c${Date.now()}${merged.length}`, name, phone, bin, notes: extra });
        added++;
      }
    });
    if (!added && !updated) return alert("No valid rows to import.");
    if (!confirm(`Import customers: ${added} new, ${updated} updated.${bad.length ? `\n${bad.length} rows skipped (missing name or BIN not 10 digits): rows ${bad.slice(0, 10).join(", ")}.` : ""}`)) return;
    state.customers = merged;
    audit("customer import", `${added} new, ${updated} updated`);
    renderCustomers();
  };
  { const h0 = reader.onload; reader.onload = () => { try { h0(); } catch (err) { alert("Import failed: " + err.message + "\nNothing was changed."); console.error(err); } }; reader.readAsText(file); }
};
document.getElementById("exportCustBtn").onclick = () => {
  const head = ["Name", "Phone", "BIN", "Notes"];
  const rows = state.customers.map((c) => [c.name, c.phone, c.bin, c.notes].map(csvCell).join(","));
  download(`customers-${stamp()}.csv`, [head.map(csvCell).join(","), ...rows].join("\n"), "text/csv");
  audit("customers exported");
};

// ---------- Load starter list button ----------
// ---------- Clean up ST- duplicate items ----------
function stDuplicates() {
  const norm = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  const bySku = new Map(state.products.map((p) => [String(p.sku).toLowerCase(), p]));
  const byName = new Map();
  state.products.forEach((p) => { if (!ST_RE.test(p.sku)) { const k = norm(p.name); if (k && !byName.has(k)) byName.set(k, p); } });
  return state.products.filter((p) => ST_RE.test(String(p.sku).trim())).map((p) => {
    const rest = String(p.sku).trim().match(ST_RE)[1];
    const keep = bySku.get(rest.toLowerCase()) || bySku.get(rest.replace(/^0+/, "").toLowerCase()) || byName.get(norm(p.name)) || null;
    return { p, keep };
  });
}
document.getElementById("stCleanBtn").onclick = () => {
  if (serverBulkBlocked()) return;
  if (!isManager()) return;
  const rows = stDuplicates();
  if (!rows.length) return alert("No items with an ST- item number were found.");
  openModal(`<h3>ST- duplicate items</h3>
    <p class="hint">Found ${rows.length} item(s) whose number starts with ST. Ticked ones have a matching regular item and no stock, so they are safe to remove. Past sales keep their own item names and are not affected. A backup file downloads first.</p>
    <div class="table-wrap" style="max-height:50vh;overflow:auto"><table class="data-table"><thead><tr><th></th><th>ST item</th><th>On hand</th><th>Matches</th></tr></thead><tbody>
    ${rows.map((r, i) => { const ok = r.keep && !(r.p.stock > 0); return `<tr><td><input type="checkbox" data-st="${i}" ${ok ? "checked" : ""}></td><td>${esc(r.p.sku)} &middot; ${esc(r.p.name)}</td><td class="${r.p.stock > 0 ? "low" : ""}">${r.p.noTrack ? "not tracked" : esc(r.p.stock)}</td><td>${r.keep ? esc(r.keep.sku) + " &middot; " + esc(r.keep.name) + (r.keep.noTrack ? "" : " (" + esc(r.keep.stock) + " on hand)") : "No match found"}</td></tr>`; }).join("")}
    </tbody></table></div>
    <div class="modal-actions"><button type="button" class="ghost" id="stCancel">Cancel</button><button type="button" class="primary" id="stGo">Remove ticked items</button></div>`);
  document.getElementById("stCancel").onclick = closeModal;
  document.getElementById("stGo").onclick = () => {
    const pick = [...document.querySelectorAll("[data-st]")].filter((c) => c.checked).map((c) => rows[Number(c.dataset.st)].p);
    if (!pick.length) return alert("Nothing is ticked.");
    if (pick.some((p) => p.stock > 0) && !confirm("Some ticked items still show stock on hand. Remove them anyway?")) return;
    document.getElementById("exportBackupBtn").click();
    const gone = new Set(pick.map((p) => p.sku));
    state.products = state.products.filter((p) => !gone.has(p.sku));
    audit("ST duplicates removed", `${pick.length} items: ${pick.slice(0, 20).map((p) => p.sku).join(", ")}${pick.length > 20 ? "..." : ""}`);
    saveState(); closeModal(); renderCategories(); renderProducts(); renderInventory();
    alert(`Removed ${pick.length} item(s).`);
  };
};

document.getElementById("loadSeedBtn").onclick = () => {
  if (serverBulkBlocked()) return;
  const seed = window.SEED_PRODUCTS || [];
  if (!isManager() || !seed.length) return;
  const have = new Set(state.products.map((p) => p.sku));
  const fresh = seed.filter((p) => !have.has(p.sku)).map((p) => ({ ...p, exempt: false }));
  if (!confirm(`Add ${fresh.length} items from the QuickBooks item list? Items you already have (same SKU) are left alone.`)) return;
  let wipe = false;
  if (state.products.some((p) => !seed.some((x) => x.sku === p.sku)) && confirm("Also delete items that are not in this list (for example the sample items)?\nOK = delete them. Cancel = keep them.")) wipe = true;
  if (wipe) state.products = state.products.filter((p) => seed.some((x) => x.sku === p.sku));
  fresh.forEach((p) => state.products.push({ ...p }));
  audit("starter list loaded", `${fresh.length} added${wipe ? ", others deleted" : ""}`);
  renderCategories(); renderProducts(); renderInventory();
};
document.getElementById("resetItemsBtn").onclick = () => {
  if (serverBulkBlocked()) return;
  const seed = window.SEED_PRODUCTS || [];
  if (!isManager() || !seed.length) return;
  if (!confirm(`REPLACE ALL ITEMS with the original QuickBooks list (${seed.length} items)?\n\nThis deletes every item you have now, including items you added, price changes and current stock counts. Stock goes back to the QuickBooks numbers. Sales history, customers and staff are kept.\n\nA backup file downloads first.`)) return;
  if ((prompt('Type RESET to confirm:') || "").trim().toUpperCase() !== "RESET") return alert("Cancelled. Nothing was changed.");
  document.getElementById("exportBackupBtn").click();
  const before = state.products.length;
  state.products = seed.map((p) => ({ ...p, exempt: false }));
  cart.items = [];
  audit("items replaced with QuickBooks list", `${before} items replaced by ${seed.length}`);
  saveState(); renderCategories(); renderProducts(); renderInventory(); renderCart();
  alert(`Done. ${seed.length} items loaded.`);
};
// ---------- Recovery code ----------
const REC_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function makeRecoveryCode() {
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  const ch = Array.from(a, (b) => REC_ALPHABET[b % 32]);
  return [0, 4, 8, 12].map((i) => ch.slice(i, i + 4).join("")).join("-");
}
const normCode = (v) => String(v).toUpperCase().replace(/[^A-Z0-9]/g, "");
function updateRecoveryStatus() {
  const el = document.getElementById("recoveryStatus");
  if (!el) return;
  el.textContent = state.recovery ? `Recovery code set on ${new Date(state.recovery.at).toLocaleDateString("en-BS")}.` : "NO recovery code set. Create one so a forgotten manager PIN can be reset.";
  el.classList.toggle("warn-text", !state.recovery);
}
function createRecovery(first) {
  if (!isManager()) return;
  if (!first && state.recovery && !confirm("Replace the current recovery code? The old one will stop working.")) return;
  const code = makeRecoveryCode();
  openModal(`
    <h3>Your recovery code</h3>
    <p class="hint">Write this down now and keep it somewhere safe, away from the counter. It is shown only once. Anyone with this code can reset a manager PIN.</p>
    <div class="recovery-code" id="recCodeShown">${esc(code)}</div>
    <div class="modal-actions">
      <button type="button" class="ghost" id="recPrint">Print</button>
      <button type="button" class="primary" id="recSaved">I have saved it</button>
    </div>`);
  document.getElementById("recPrint").onclick = () => {
    els.printRoot.innerHTML = `<article class="receipt"><div class="center store">${esc(state.settings.storeName)}</div><div class="center bold">POS RECOVERY CODE</div><div class="center bold">${esc(code)}</div><div class="center tiny">Keep safe. Lets a manager reset a forgotten PIN.</div></article>`;
    window.print();
  };
  document.getElementById("recSaved").onclick = () => {
    const salt = newSalt();
    state.recovery = { salt, hash: hashPin(normCode(code), salt), at: new Date().toISOString() };
    audit("recovery code created");
    closeModal();
    updateRecoveryStatus();
  };
}
document.getElementById("recoveryBtn").onclick = () => createRecovery();

function showRecoverPanel(on) {
  document.getElementById("loginPanel").classList.toggle("hidden", on);
  document.getElementById("recoverPanel").classList.toggle("hidden", !on);
  document.getElementById("loginTitle").textContent = on ? "Reset manager PIN" : "Sign in";
  if (on) {
    document.getElementById("recUser").innerHTML = state.users.filter((u) => u.role === "manager").map((u) => `<option value="${esc(u.id)}">${esc(u.name)}</option>`).join("");
    ["recCode", "recPin", "recPin2"].forEach((id) => { document.getElementById(id).value = ""; });
  }
}
document.getElementById("forgotBtn").onclick = () => {
  if (!state.recovery) return alert("No recovery code was ever created on this computer, so the PIN can't be reset from here.");
  showRecoverPanel(true);
};
document.getElementById("recBack").onclick = () => showRecoverPanel(false);
document.getElementById("recGo").onclick = () => {
  const sec = state.security;
  if (Date.now() < sec.until) return alert(`Too many wrong attempts. Try again in ${Math.ceil((sec.until - Date.now()) / 1000)} seconds.`);
  const u = state.users.find((x) => x.id === document.getElementById("recUser").value);
  const code = normCode(document.getElementById("recCode").value);
  const p1 = document.getElementById("recPin").value, p2 = document.getElementById("recPin2").value;
  if (!u || !state.recovery || hashPin(code, state.recovery.salt) !== state.recovery.hash) {
    sec.fails += 1;
    audit("recovery failed", u ? u.name : "");
    if (sec.fails >= 5) { sec.until = Date.now() + 5 * 60 * 1000; sec.fails = 0; audit("login locked", "5 wrong recovery attempts"); }
    saveState();
    return alert(sec.until > Date.now() ? "Too many wrong attempts. Locked for 5 minutes." : "That recovery code is not right.");
  }
  if (p1 !== p2) return alert("The two PINs don't match.");
  if (!/^\d{4,8}$/.test(p1)) return alert("PIN must be 4 to 8 digits.");
  if (isWeakPin(p1)) return alert("That PIN is too easy to guess.");
  u.salt = newSalt();
  u.hash = hashPin(p1, u.salt);
  sec.fails = 0; sec.until = 0;
  session = u;
  lastActive = Date.now();
  document.getElementById("login").classList.add("hidden");
  showRecoverPanel(false);
  applyRole();
  audit("PIN reset by recovery code", u.name);
  setTimeout(() => { alert("PIN changed. Now save a NEW recovery code."); createRecovery(true); }, 100);
};
document.getElementById("loginPin").maxLength = 8;
document.getElementById("loadCustSeedBtn").onclick = () => {
  if (serverBulkBlocked()) return;
  const seed = window.SEED_CUSTOMERS || [];
  if (!isManager() || !seed.length) return;
  const digits = (v) => String(v || "").replace(/\D/g, "");
  const key = (c) => `${c.name.toLowerCase()}|${digits(c.phone)}`;
  const have = new Set(state.customers.map(key));
  const fresh = seed.filter((c) => !have.has(key(c)));
  if (!confirm(`Add ${fresh.length} customers from the QuickBooks list? Customers already here (same name and phone) are left alone.`)) return;
  fresh.forEach((c, i) => state.customers.push({ id: `q${Date.now()}${i}`, name: c.name, phone: c.phone, bin: c.bin, notes: c.notes }));
  audit("customer list loaded", `${fresh.length} added`);
  renderCustomers();
};
// ---------- Quotes ----------
const todayStr = () => new Date().toLocaleDateString("en-CA");
function addDays(n) { const d = new Date(); d.setDate(d.getDate() + n); return d.toLocaleDateString("en-CA"); }
function quoteStatus(q) { return q.status === "open" && q.validUntil < todayStr() ? "expired" : q.status; }

function quoteForm() {
  if (!cart.items.length) return alert("Add the items to the sale first, then click Quote.");
  const cust = state.customers.find((x) => x.id === cart.customerId) || {};
  const walkin = cart.customerId === "c1";
  const t = cartTotals();
  openModal(`
    <h3>Save quote</h3>
    <form class="stack-form" id="quoteForm">
      <label>Quote for<input name="who" value="${esc(walkin ? "" : cust.name || "")}" placeholder="Customer or company name"></label>
      <label>Phone<input name="phone" value="${esc(walkin ? "" : cust.phone || "")}"></label>
      <label>Valid for (days)<input name="days" type="number" min="1" max="365" step="1" value="14" required></label>
      <label>Notes on the quote<textarea name="notes" rows="3" placeholder="Job name, delivery, special terms"></textarea></label>
      <div class="change-due">Quote total $${money(t.total)}</div>
      <p class="hint">Stock is not held for a quote. Prices are honored only until the valid-until date.</p>
      <div class="modal-actions">
        <button type="button" class="ghost" id="modalCancel">Cancel</button>
        <button class="primary" type="submit">Save and print</button>
      </div>
    </form>`);
  document.getElementById("modalCancel").onclick = closeModal;
  document.getElementById("quoteForm").onsubmit = (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const days = Math.min(365, Math.max(1, Math.floor(Number(fd.get("days")) || 14)));
    const st = state.settings;
    const q = {
      no: `Q-${state.quoteSeq}`, at: new Date().toISOString(), by: session ? session.name : "",
      who: String(fd.get("who")).trim(), phone: String(fd.get("phone")).trim(), bin: walkin ? "" : (cust.bin || ""),
      customerId: cart.customerId, validUntil: addDays(days), notes: String(fd.get("notes")).trim(),
      items: cart.items.map((i) => ({ ...i })), subtotal: t.subtotal, vat: t.vat, discount: t.discount, total: t.total,
      status: "open", store: { storeName: st.storeName, legalName: st.legalName, addr1: st.addr1, addr2: st.addr2, phone: st.phone, email: st.email, vatNo: st.vatNo }
    };
    if (USE_SERVER) { serverSaveQuote(q); return; }
    state.quoteSeq += 1;
    state.quotes.push(q);
    audit("quote saved", `${q.no} $${money(q.total)}`);
    resetCart();
    saveState();
    closeModal();
    renderCart();
    printQuote(q, false);
  };
}

function quoteHTML(q) {
  const st = q.store || state.settings;
  const rows = q.items.map((i) => {
    const a = lineAmounts(i);
    return `<tr><td>${esc(i.sku)}</td><td>${esc(i.name)}${window.POSTax.lineClass(i) === "exempt" ? " <em>(VAT exempt)</em>" : window.POSTax.lineClass(i) === "zero" ? " <em>(zero-rated)</em>" : ""}${i.desc ? `<div class="q-desc">${esc(i.desc)}</div>` : ""}</td><td class="num">${esc(i.qty)}${i.unit ? " " + esc(i.unit) : ""}</td><td class="num">$${money(i.price)}</td><td class="num">$${money(a.vat)}</td><td class="num">$${money(a.incVat)}</td></tr>`;
  }).join("");
  return `<article class="quote-doc">
    <div class="q-head">
      <div><strong class="q-store">${esc(st.storeName)}</strong>
        <div>${esc(st.legalName)}</div><div>${esc(st.addr1)}${st.addr2 ? ", " + esc(st.addr2) : ""}</div>
        <div>${esc(st.phone)}${st.email ? " &middot; " + esc(st.email) : ""}</div>
        ${st.vatNo ? `<div>VAT Reg. No. ${esc(st.vatNo)}</div>` : ""}</div>
      <div class="q-title"><h1>QUOTE</h1><div><strong>${esc(q.no)}</strong></div>
        <div>Date: ${esc(new Date(q.at).toLocaleDateString("en-BS"))}</div><div>Valid until: <strong>${esc(q.validUntil)}</strong></div></div>
    </div>
    <div class="q-cust"><strong>Prepared for:</strong> ${esc(q.who || "—")}${q.phone ? " &middot; " + esc(q.phone) : ""}${q.bin ? " &middot; BIN " + esc(q.bin) : ""}</div>
    <table><thead><tr><th>Item</th><th>Description</th><th class="num">Qty</th><th class="num">Unit price</th><th class="num">VAT</th><th class="num">Amount</th></tr></thead><tbody>${rows}</tbody></table>
    <div class="q-tot">
      <div><span>${taxConfig().legacy ? "Subtotal (ex VAT)" : "Subtotal (before tax)"}</span><span>$${money(q.subtotal)}</span></div>
      ${taxRows(q, (a, b) => `<div><span>${a}</span><span>${b}</span></div>`, "Bahamas VAT 10%")}
      ${q.discount ? `<div><span>Discount</span><span>-$${money(q.discount)}</span></div><div><span>VAT included after discount</span><span>$${money(netVat(q))}</span></div>` : ""}
      <div class="grand"><span>TOTAL BSD</span><span>$${money(q.total)}</span></div>
    </div>
    ${q.notes ? `<div class="q-notes"><strong>Notes:</strong> ${esc(q.notes).replace(/\n/g, "<br>")}</div>` : ""}
    <div class="q-terms">This is a quote, not a tax invoice. Prices are valid until ${esc(q.validUntil)} and may change after that. Stock is not reserved until the sale is paid. Prepared by ${esc(q.by)}.</div>
    <div class="q-sign"><div>Accepted by (name and signature)</div><div>Date</div></div>
  </article>`;
}
function quoteReceiptHTML(q) {
  const st = q.store || state.settings;
  const row = (a, b) => `<div class="row"><span>${a}</span><span>${b}</span></div>`;
  return `<article class="receipt">
    <div class="center store">${esc(st.storeName)}</div><div class="center">${esc(st.addr1)}</div><div class="center">${esc(st.phone)}</div>
    <hr class="dash" /><div class="center bold">QUOTE ${esc(q.no)}</div>
    ${row("Date", esc(new Date(q.at).toLocaleDateString("en-BS")))}${row("Valid until", esc(q.validUntil))}${row("For", esc(q.who || "—"))}
    <hr class="dash" />
    ${q.items.map((i) => { const a = lineAmounts(i); return row(`${esc(i.qty)}${i.unit ? " " + esc(i.unit) : ""} x ${esc(i.name)}`, "$" + money(a.incVat)) + `<div class="tiny">${esc(i.sku)} @ $${money(i.price)} ${lineTaxNote(i, a)}</div>`; }).join("")}
    <hr class="dash" />
    ${row(taxConfig().legacy ? "Subtotal ex VAT" : "Subtotal before tax", "$" + money(q.subtotal))}${taxRows(q, row, "VAT 10%")}${q.discount ? row("Discount", "-$" + money(q.discount)) + row("VAT in total after discount", "$" + money(netVat(q))) : ""}
    <div class="row bold"><span>TOTAL BSD</span><span>$${money(q.total)}</span></div>
    ${q.notes ? `<div class="tiny">${esc(q.notes)}</div>` : ""}
    <div class="tiny">Quote only, not a tax invoice. Valid until ${esc(q.validUntil)}. Stock not reserved.</div>
  </article>`;
}
function printQuote(q, thermal) {
  els.printRoot.innerHTML = thermal ? quoteReceiptHTML(q) : quoteHTML(q);
  document.getElementById("pageStyle").textContent = thermal ? "" : "@page{size:letter;margin:.5in}";
  document.documentElement.classList.toggle("sheet-print", !thermal);
  audit("quote printed", q.no);
  window.print();
}

function renderQuotes() {
  const q = document.getElementById("quoteSearch").value.trim();
  const f = document.getElementById("quoteFilter").value;
  const all = state.quotes.slice().reverse().filter((x) => tokensMatch(`${x.no} ${x.who} ${x.phone} ${x.by} ${x.receiptNo || ""}`, q) && (f === "all" || quoteStatus(x) === f));
  document.getElementById("quotesBody").innerHTML = all.slice(0, 200).map((x) => {
    const stt = quoteStatus(x);
    return `<tr class="${stt === "declined" ? "void-row" : ""}">
      <td>${esc(x.no)}</td><td>${esc(new Date(x.at).toLocaleDateString("en-BS"))}</td><td>${esc(x.who || "—")}</td>
      <td>$${money(x.total)}</td><td>${esc(x.validUntil)}</td>
      <td><strong>${esc(stt)}</strong>${x.receiptNo ? " " + esc(x.receiptNo) : ""}</td>
      <td><button type="button" class="link-btn" data-qprint="${esc(x.no)}">Print</button>
        <button type="button" class="link-btn" data-qthermal="${esc(x.no)}">Receipt</button>
        ${stt === "open" || stt === "expired" ? `<button type="button" class="link-btn" data-qsell="${esc(x.no)}">Sell</button> <button type="button" class="link-btn" data-qdecline="${esc(x.no)}">Decline</button>` : ""}
        ${isManager() ? `<button type="button" class="link-btn danger" data-qdelete="${esc(x.no)}">Delete</button>` : ""}</td></tr>`;
  }).join("") || `<tr><td colspan="7" class="more-note">No quotes yet. Build the items on the Register, then click Quote.</td></tr>`;
}
async function sellQuote(q) {
  if (USE_SERVER) {
    // Another register may have sold or declined it since this list was loaded.
    try { await refreshQuotes(); } catch (err) { return alert(`Could not check the quote on the server: ${err && err.message ? err.message : err}`); }
    q = state.quotes.find((x) => x.no === q.no);
    if (!q) return alert("That quote is no longer on the server.");
    if (q.status === "declined") return alert(`${q.no} was declined.`);
  }
  if (cart.items.length) return alert("Finish, hold or clear the current sale first.");
  if (q.status === "converted") return alert(`Already sold on receipt ${q.receiptNo}.`);
  if (quoteStatus(q) === "expired" && !confirm(`This quote expired on ${q.validUntil}. Sell at the quoted prices anyway?`)) return;
  cart.items = q.items.map((i) => ({ ...i, ...taxFieldsFor(i.sku, i) }));
  cart.discount = q.discount || 0;
  cart.discountPct = null;
  setDiscountMode("$");
  markDiscountChips();
  cart.customerId = state.customers.some((x) => x.id === q.customerId) ? q.customerId : "c1";
  cart.quoteNo = q.no;
  els.customerBin.value = q.bin || "";
  els.discountInput.value = q.discount || "";
  audit("quote loaded to register", q.no);
  switchView("register");
  renderCart();
}
document.getElementById("quoteBtn").onclick = quoteForm;
document.getElementById("quoteSearch").oninput = renderQuotes;
document.getElementById("quoteFilter").onchange = renderQuotes;
document.getElementById("quotesBody").addEventListener("click", (e) => {
  const t = e.target.closest("button");
  if (!t) return;
  const no = t.dataset.qprint || t.dataset.qthermal || t.dataset.qsell || t.dataset.qdecline || t.dataset.qdelete;
  const q = state.quotes.find((x) => x.no === no);
  if (!q) return;
  if (t.dataset.qprint) printQuote(q, false);
  else if (t.dataset.qthermal) printQuote(q, true);
  else if (t.dataset.qsell) sellQuote(q);
  else if (t.dataset.qdecline && USE_SERVER) { if (confirm(`Mark ${no} as declined?`)) serverQuoteAction(no, "decline"); }
  else if (t.dataset.qdelete && USE_SERVER) { if (isManager() && confirm(`Remove ${no} from the list? It is hidden, not erased.`)) serverQuoteAction(no, "remove"); }
  else if (t.dataset.qdecline) { if (confirm(`Mark ${no} as declined?`)) { q.status = "declined"; audit("quote declined", no); saveState(); renderQuotes(); } }
  else if (t.dataset.qdelete && isManager() && confirm(`Delete ${no}? This cannot be undone.`)) {
    state.quotes = state.quotes.filter((x) => x.no !== no); audit("quote deleted", no); saveState(); renderQuotes();
  }
});
// ---------- Payments helpers ----------
function paymentsOf(sale) {
  return sale.payments?.length ? sale.payments : [{ method: sale.tender === "Cash" ? "Cash" : "Card", amount: sale.total }];
}
function newPayOf(sale, m) { return r2(paymentsOf(sale).filter((p) => p.method === m && !p.earlier).reduce((a, p) => a + p.amount, 0)); }
function payOf(sale, m) { return r2(paymentsOf(sale).filter((p) => p.method === m).reduce((a, p) => a + p.amount, 0)); }
function splitRefund(sale, amount) {
  const pays = paymentsOf(sale).map((p) => (p.method === "Exchange credit" ? { ...p, method: "Cash" } : p));
  const total = pays.reduce((a, p) => a + p.amount, 0) || 1;
  let left = r2(amount);
  return pays.map((p, i) => {
    const a = i === pays.length - 1 ? left : r2(amount * p.amount / total);
    left = r2(left - a);
    return { method: p.method, amount: a };
  });
}
function describePay(sale) {
  const p = paymentsOf(sale);
  return p.length > 1 ? p.map((x) => `${x.method} $${money(x.amount)}`).join(" + ") : p[0].method;
}
function payRowsHTML(sale) {
  const row = (a, b) => `<div class="row"><span>${a}</span><span>${b}</span></div>`;
  const p = paymentsOf(sale);
  if (p.length === 1 && p[0].method === "Account") {
    const a = sale.account || {};
    return row("CHARGED TO ACCOUNT", "$" + money(p[0].amount))
      + (a.balanceAfter != null ? row("Account balance now", "$" + money(a.balanceAfter)) : "")
      + (a.due ? row("Payment due by", esc(a.due)) : "")
      + `<div class="tiny">Customer signature: ______________________</div>`;
  }
  if (p.length === 1 && (p[0].method === "Cheque" || p[0].method === "Transfer")) return row(esc(p[0].method), "$" + money(p[0].amount)) + (p[0].reference ? row("Reference", esc(p[0].reference)) : "");
  if (p.length === 1 && !p[0].earlier) return row("Tender", esc(p[0].method)) + row("Amount tendered", "$" + money(sale.tendered)) + row("Change", "$" + money(sale.change));
  let out = p.map((x) => row(x.earlier ? `Layaway ${esc(x.method)}` : esc(x.method), "$" + money(x.amount))).join("");
  const cash = p.find((x) => x.tendered !== undefined);
  if (cash) out += row("Cash tendered", "$" + money(cash.tendered)) + row("Change", "$" + money(cash.change));
  return out;
}

// ---------- Cash drawer ----------
function currentShift() { return state.shifts.find((x) => !x.closedAt && (!USE_SERVER || x.mine)); }
function cashNet(from, to) {
  const inR = (iso) => iso >= from && iso <= to;
  let sum = 0;
  // In server mode the list holds every register's sales; a drawer only counts its own register's.
  // Cash taken counts for the register that made the sale; a refund counts for the register that paid it out.
  const mine = (code) => !USE_SERVER || String(code || "").toLowerCase() === String(state.settings.registerId || "").toLowerCase();
  state.sales.forEach((sl) => {
    if (inR(sl.at) && mine(sl.register)) sum += newPayOf(sl, "Cash");
    (sl.returns || []).forEach((r) => { if (inR(r.at) && mine(r.register)) sum -= (r.pay || splitRefund(sl, r.refund)).filter((p) => p.method === "Cash").reduce((a, p) => a + p.amount, 0); });
    if (sl.voided && sl.voidedAt && inR(sl.voidedAt) && mine(sl.voidRegister)) sum -= payOf(sl, "Cash");
  });
  state.layaways.forEach((l) => {
    l.payments.forEach((p) => { if (p.method === "Cash" && inR(p.at) && mine(p.register)) sum += p.amount; });
    if (l.cancel && inR(l.cancel.at) && mine(l.cancel.register)) sum -= l.cancel.pay.filter((p) => p.method === "Cash").reduce((a, p) => a + p.amount, 0);
  });
  return r2(sum);
}
function shiftSummary(sh) {
  // In server mode the server works the figures out from the database, never the till.
  if (USE_SERVER) return { sales: sh.sales, inn: sh.inn, out: sh.out, expected: sh.expected };
  const sales = cashNet(sh.openedAt, sh.closedAt || new Date().toISOString());
  const inn = r2(sh.moves.filter((m) => m.amount > 0).reduce((a, m) => a + m.amount, 0));
  const out = r2(-sh.moves.filter((m) => m.amount < 0).reduce((a, m) => a + m.amount, 0));
  return { sales, inn, out, expected: r2(sh.float + sales + inn - out) };
}
function updateDrawerNote() {
  const b = document.getElementById("drawerBtn");
  if (!b) return;
  const sh = currentShift();
  b.textContent = sh ? `Drawer open since ${new Date(sh.openedAt).toLocaleTimeString("en-BS", { hour: "2-digit", minute: "2-digit" })}` : "Drawer CLOSED. Click to open";
  b.classList.toggle("warn", !sh);
}
function renderDrawer() {
  const box = document.getElementById("drawerPanel");
  const sh = currentShift();
  const fmt = (iso) => new Date(iso).toLocaleString("en-BS");
  const cell = (a, b) => `<div><span>${a}</span><strong>${b}</strong></div>`;
  let html;
  if (!sh) {
    html = `<h3>The drawer is closed</h3><p class="hint">Count the cash in the drawer and enter it as the starting float. Sales are blocked until the drawer is open.</p>
      <div class="toolbar"><input id="drawerFloat" type="number" min="0" step="0.01" placeholder="Starting float, e.g. 100.00" /><button id="openDrawerBtn" class="primary" type="button">Open drawer</button></div>`;
  } else {
    const x = shiftSummary(sh);
    html = `<h3>Drawer open since ${esc(fmt(sh.openedAt))} (${esc(sh.openedBy)})</h3>
      <div class="report-grid">${cell("Starting float", "$" + money(sh.float))}${cell("Cash sales (net of refunds)", "$" + money(x.sales))}${cell("Paid in", "$" + money(x.inn))}${cell("Paid out", "-$" + money(x.out))}${cell("Expected in drawer", "$" + money(x.expected))}</div>
      <div class="toolbar"><button id="moveBtn" class="ghost" type="button">Paid in / Paid out</button>${isManager() ? '<button id="noSaleBtn" class="ghost" type="button">No sale / open drawer</button>' : ""}<button id="closeDrawerBtn" class="primary" type="button">Close drawer</button></div>
      ${sh.moves.length ? `<ul>${sh.moves.map((m) => `<li>${esc(new Date(m.at).toLocaleTimeString("en-BS"))} ${m.amount > 0 ? "Paid in" : "Paid out"} $${money(Math.abs(m.amount))}${m.reason ? ": " + esc(m.reason) : ""} (${esc(m.by)})</li>`).join("")}</ul>` : ""}`;
  }
  const closed = state.shifts.filter((x) => x.closedAt).slice(-15).reverse();
  if (isManager() && closed.length) {
    html += `<h3>Recent drawer counts</h3><div class="table-wrap"><table class="data-table"><thead><tr><th>Opened</th><th>Closed</th><th>By</th><th>Expected</th><th>Counted</th><th>Over / short</th><th></th></tr></thead><tbody>${closed.map((x) => `<tr><td>${esc(fmt(x.openedAt))}</td><td>${esc(fmt(x.closedAt))}</td><td>${esc(x.closedBy)}</td><td>$${money(x.expected)}</td><td>$${money(x.counted)}</td><td class="${Math.abs(x.diff) >= 0.005 ? "low" : ""}">${x.diff > 0 ? "+" : ""}${money(x.diff)}</td><td><button type="button" class="link-btn" data-shiftprint="${esc(x.id)}">Print</button></td></tr>`).join("")}</tbody></table></div>`;
  }
  box.innerHTML = html;
  updateDrawerNote();
}
function printShift(sh) {
  const row = (a, b) => `<div class="row"><span>${a}</span><span>${b}</span></div>`;
  const x = shiftSummary(sh);
  els.printRoot.innerHTML = `<article class="receipt">
    <div class="center store">${esc(state.settings.storeName)}</div><div class="center bold">CASH DRAWER REPORT</div>
    ${row("Opened", esc(new Date(sh.openedAt).toLocaleString("en-BS")))}${row("By", esc(sh.openedBy))}
    ${row("Closed", esc(new Date(sh.closedAt).toLocaleString("en-BS")))}${row("By", esc(sh.closedBy))}
    <hr class="dash" />
    ${row("Starting float", "$" + money(sh.float))}${row("Cash sales (net)", "$" + money(x.sales))}${row("Paid in", "$" + money(x.inn))}${row("Paid out", "-$" + money(x.out))}
    <div class="row bold"><span>EXPECTED</span><span>$${money(sh.expected)}</span></div>
    <div class="row bold"><span>COUNTED</span><span>$${money(sh.counted)}</span></div>
    <div class="row bold"><span>${sh.diff < 0 ? "SHORT" : sh.diff > 0 ? "OVER" : "BALANCED"}</span><span>${sh.diff ? "$" + money(Math.abs(sh.diff)) : ""}</span></div>
    ${sh.note ? `<div class="tiny">${esc(sh.note)}</div>` : ""}
    <hr class="dash" /><div class="tiny">Counted by: ____________  Checked by: ____________</div></article>`;
  window.print();
}
document.getElementById("drawerPanel").addEventListener("click", (e) => {
  const t = e.target.closest("button");
  if (!t) return;
  if (t.id === "openDrawerBtn") {
    const v = document.getElementById("drawerFloat").value;
    if (v === "" || !(Number(v) >= 0)) return alert("Enter the starting float (0 is fine).");
    if (USE_SERVER) { serverOpenDrawer(r2(v)); return; }
    state.shifts.push({ id: `S${Date.now()}`, openedAt: new Date().toISOString(), openedBy: session.name, float: r2(v), moves: [] });
    audit("drawer opened", `float $${money(v)}`);
    saveState(); renderDrawer();
  } else if (t.id === "noSaleBtn") {
    if (!isManager()) return;
    if (!confirm("Open the drawer with no sale?")) return;
    const why = "";
    openDrawer(true).then((ok) => { if (ok) { if (USE_SERVER) serverNoSale(why); else { audit("drawer opened (no sale)", why); saveState(); } } });
  } else if (t.id === "moveBtn") {
    openModal(`<h3>Paid in / Paid out</h3><form class="stack-form" id="moveForm">
      <label>Type<select name="kind"><option value="out">Paid out (cash taken from drawer)</option><option value="in">Paid in (cash added)</option></select></label>
      <label>Amount<input name="amount" type="number" min="0.01" step="0.01" required></label>
      <div class="modal-actions"><button type="button" class="ghost" id="modalCancel">Cancel</button><button class="primary" type="submit">Save</button></div></form>`);
    document.getElementById("modalCancel").onclick = closeModal;
    document.getElementById("moveForm").onsubmit = (ev) => {
      ev.preventDefault();
      const fd = new FormData(ev.target);
      const amt = r2(fd.get("amount")) * (fd.get("kind") === "out" ? -1 : 1);
      if (USE_SERVER) { serverDrawerMove(String(fd.get("kind")), r2(fd.get("amount")), ""); return; }
      currentShift().moves.push({ at: new Date().toISOString(), by: session.name, amount: amt, reason: "" });
      audit(amt < 0 ? "drawer paid out" : "drawer paid in", `$${money(Math.abs(amt))}`);
      saveState(); closeModal(); renderDrawer();
    };
  } else if (t.id === "closeDrawerBtn") {
    const sh = currentShift(), x = shiftSummary(sh);
    openModal(`<h3>Close drawer</h3><form class="stack-form" id="closeForm">
      <p class="hint">Count all the cash in the drawer, including the float, and enter the total.</p>
      <label>Cash counted<input name="counted" type="number" min="0" step="0.01" required></label>
      <div class="change-due" id="diffPreview">Expected $${money(x.expected)}</div>
      <label>Note (optional)<input name="note" placeholder="Explain any difference"></label>
      <div class="modal-actions"><button type="button" class="ghost" id="modalCancel">Cancel</button><button class="primary" type="submit">Close drawer</button></div></form>`);
    document.getElementById("modalCancel").onclick = closeModal;
    const form = document.getElementById("closeForm");
    form.elements.counted.oninput = () => {
      const d = r2((Number(form.elements.counted.value) || 0) - x.expected);
      document.getElementById("diffPreview").textContent = `Expected $${money(x.expected)}. ${d === 0 ? "Balanced" : d > 0 ? "Over $" + money(d) : "Short $" + money(-d)}`;
    };
    form.onsubmit = (ev) => {
      ev.preventDefault();
      const counted = r2(form.elements.counted.value), diff = r2(counted - x.expected);
      if (Math.abs(diff) >= 5 && !form.elements.note.value.trim()) return alert("The difference is $5 or more. Please add a note explaining it.");
      if (USE_SERVER) { serverCloseDrawer(sh, counted, form.elements.note.value.trim()); return; }
      Object.assign(sh, { closedAt: new Date().toISOString(), closedBy: session.name, expected: x.expected, counted, diff, note: form.elements.note.value.trim() });
      audit("drawer closed", `expected $${money(x.expected)} counted $${money(counted)} diff ${diff}`);
      saveState(); closeModal(); renderDrawer(); printShift(sh);
    };
  } else if (t.dataset.shiftprint) {
    const sh = state.shifts.find((x) => x.id === t.dataset.shiftprint);
    if (sh) printShift(sh);
  }
});
document.getElementById("drawerBtn").onclick = () => switchView("drawer");
updateDrawerNote();
// ---------- Stock: count, receive, low stock ----------
const STOCK_ALL = "__all__", STOCK_UNTRACKED = "__untracked__";
let stockTab = "count", cntCurrent = null, cntReview = false, cntChoices = [], rcvCurrent = null, rcvChoices = [];
const rcvDraft = { supplier: "", ref: "", lines: [], makeBill: true, vat: "", other: "", paidNow: false, paidMethod: "Cash" };
const inScope = (p, sc) => sc === STOCK_ALL || (sc === STOCK_UNTRACKED ? !!p.noTrack : p.category === sc);
const scopeLabel = (sc) => (sc === STOCK_ALL ? "All items" : sc === STOCK_UNTRACKED ? "Items not tracked yet" : sc);
const openCount = () => state.counts.find((x) => x.status === "open");
const qtyOk = (p, v) => v >= 0 && (p.unit ? true : Number.isInteger(v));
function stockFind(text, scope) {
  const q = text.trim();
  if (!q) return { match: null, list: [] };
  const exact = findProduct(q);
  if (exact) return { match: exact, list: [] };
  const list = state.products.filter((p) => tokensMatch(productText(p), q)).slice(0, 8);
  return list.length === 1 ? { match: list[0], list: [] } : { match: null, list };
}
const choiceBtns = (list, attr) => list.length ? `<div class="choices">${list.map((p) => `<button type="button" class="ghost" ${attr}="${esc(p.sku)}">${esc(p.name)} <small>${esc(p.sku)}</small></button>`).join("")}</div>` : "";

function renderStock() {
  ["count", "receive", "low"].forEach((t) => {
    document.getElementById("stab-" + t).classList.toggle("hidden", t !== stockTab);
  });
  document.querySelectorAll("[data-stab]").forEach((b) => b.classList.toggle("active", b.dataset.stab === stockTab));
  if (stockTab === "count") renderCountTab();
  if (stockTab === "receive") renderReceiveTab();
  if (stockTab === "low") renderLowTab();
}

function countRows(sess) {
  return Object.values(sess.lines).map((l) => {
    const p = state.products.find((x) => x.sku === l.sku);
    const diff = l.noTrack ? null : r3(l.counted - l.sys);
    return { l, p, name: p ? p.name : l.sku, cat: p ? p.category : "", diff, val: diff === null || !p ? null : r2(diff * (p.cost || 0)) };
  });
}
function renderCountTab() {
  const box = document.getElementById("stab-count");
  const sess = openCount();
  const cats = categories().filter((x) => x !== "All");
  if (!sess) {
    const past = state.counts.slice().reverse().slice(0, 10);
    box.innerHTML = `<h3>Start a stock count</h3>
      <p class="hint">Counting an item that is not tracked yet starts tracking it. Choose a small area (one department) so a count takes an hour, not a week.</p>
      <div class="toolbar">
        <input id="cntName" value="${esc("Count " + new Date().toLocaleDateString("en-BS"))}" />
        <select id="cntScope"><option value="${STOCK_UNTRACKED}">Items not tracked yet (${state.products.filter((p) => p.noTrack).length})</option><option value="${STOCK_ALL}">All items</option>${cats.map((x) => `<option value="${esc(x)}">${esc(x)}</option>`).join("")}</select>
        <label class="inline"><input id="cntBlind" type="checkbox" checked /> Blind count (hide system quantity)</label>
        <button id="cntStart" class="primary" type="button">Start count</button>
      </div>
      ${past.length ? `<h3>Past counts</h3><div class="table-wrap"><table class="data-table"><thead><tr><th>Name</th><th>Started</th><th>Area</th><th>Items counted</th><th>Status</th><th></th></tr></thead><tbody>${past.map((x) => `<tr><td>${esc(x.name)}</td><td>${esc(new Date(x.startedAt).toLocaleDateString("en-BS"))}</td><td>${esc(scopeLabel(x.scope))}</td><td>${Object.keys(x.lines).length}</td><td>${esc(x.status)}</td><td><button type="button" class="link-btn" data-sessprint="${esc(x.id)}">Print</button> <button type="button" class="link-btn" data-sesscsv="${esc(x.id)}">CSV</button></td></tr>`).join("")}</tbody></table></div>` : ""}`;
    return;
  }
  const inS = state.products.filter((p) => inScope(p, sess.scope));
  const done = inS.filter((p) => sess.lines[p.sku]).length;
  if (cntReview) return renderCountReview(box, sess, inS, done);
  const cur = cntCurrent ? state.products.find((p) => p.sku === cntCurrent) : null;
  const recent = Object.values(sess.lines).sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 8);
  box.innerHTML = `<h3>${esc(sess.name)}</h3>
    <p class="hint">Area: ${esc(scopeLabel(sess.scope))}. Counted ${done} of ${inS.length} items in this area. ${sess.blind ? "Blind count: system quantities are hidden." : ""}</p>
    <div class="toolbar"><input id="cntFind" placeholder="Scan or type item number, UPC, lookup code or name, then Enter" autocomplete="off" /><button id="cntReviewBtn" class="primary" type="button">Review and finish</button></div>
    ${choiceBtns(cntChoices, "data-cntpick")}
    ${cur ? `<div class="count-card"><strong>${esc(cur.name)}</strong><div class="hint">${esc(cur.category)} &middot; ${esc(cur.sku)}${cur.unit ? " &middot; sold by " + esc(cur.unit) : ""}</div>
      <div>System quantity: <strong>${sess.blind ? "hidden" : cur.noTrack ? "not tracked" : esc(cur.stock)}</strong>${sess.lines[cur.sku] ? ` &middot; Counted so far: <strong>${esc(sess.lines[cur.sku].counted)}</strong>` : ""}</div>
      <div class="toolbar"><input id="cntQty" type="number" min="0" step="${cur.unit ? "any" : "1"}" placeholder="Quantity on the shelf" /><button type="button" class="primary" data-cnt="set">Set count</button><button type="button" class="ghost" data-cnt="add">Add to count</button></div>
      <p class="hint">Enter = Set. Use Add when the same item is in more than one place.</p></div>` : ""}
    ${recent.length ? `<h3>Just counted</h3><ul>${recent.map((l) => { const p = state.products.find((x) => x.sku === l.sku); return `<li>${esc(p ? p.name : l.sku)}: ${esc(l.counted)}</li>`; }).join("")}</ul>` : ""}`;
  document.getElementById(cur ? "cntQty" : "cntFind").focus();
}
function renderCountReview(box, sess, inS, done) {
  const rows = countRows(sess).sort((a, b) => Math.abs(b.val || 0) - Math.abs(a.val || 0) || Math.abs(b.diff || 0) - Math.abs(a.diff || 0));
  const diffs = rows.filter((r) => r.diff);
  const netUnits = r3(diffs.reduce((a, r) => a + r.diff, 0)), netVal = r2(diffs.reduce((a, r) => a + (r.val || 0), 0));
  const newlyTracked = rows.filter((r) => r.l.noTrack).length;
  const uncounted = inS.length - done;
  box.innerHTML = `<h3>Review: ${esc(sess.name)}</h3>
    <div class="report-grid"><div><span>Items counted</span><strong>${rows.length}</strong></div><div><span>With a difference</span><strong>${diffs.length}</strong></div><div><span>Net units</span><strong>${netUnits}</strong></div><div><span>Net value at cost</span><strong>${netVal < 0 ? "-" : ""}$${money(Math.abs(netVal))}</strong></div><div><span>Start tracking</span><strong>${newlyTracked}</strong></div><div><span>Not counted</span><strong>${uncounted}</strong></div></div>
    <div class="table-wrap"><table class="data-table"><thead><tr><th>SKU</th><th>Item</th><th>System</th><th>Counted</th><th>Difference</th><th>Value</th></tr></thead><tbody>${rows.slice(0, 300).map((r) => `<tr><td>${esc(r.l.sku)}</td><td>${esc(r.name)}</td><td>${r.l.noTrack ? "not tracked" : esc(r.l.sys)}</td><td>${esc(r.l.counted)}</td><td class="${r.diff ? "low" : ""}">${r.diff === null ? "new" : (r.diff > 0 ? "+" : "") + r.diff}</td><td>${r.val === null ? "" : (r.val < 0 ? "-" : "") + "$" + money(Math.abs(r.val))}</td></tr>`).join("")}</tbody></table></div>
    ${rows.length > 300 ? `<p class="hint">Showing the 300 biggest of ${rows.length}. The printout and CSV have all of them.</p>` : ""}
    <label class="inline"><input id="cntZero" type="checkbox" /> Also set the ${uncounted} uncounted items in this area to 0 (only if you counted the whole area)</label>
    <div class="toolbar"><button id="cntBack" class="ghost" type="button">Back to counting</button><button id="cntPrint" class="ghost" type="button">Print</button><button id="cntCsv" class="ghost" type="button">CSV</button><button id="cntCancel" class="ghost danger" type="button">Discard count</button><button id="cntApply" class="primary" type="button">Apply to stock</button></div>
    <p class="hint">Applying keeps sales made since each item was counted: only the difference found is added or removed. Items that were not tracked start tracking at the counted quantity.</p>`;
}
function countCSV(sess) {
  const head = ["SKU", "Name", "Department", "SystemAtCount", "Counted", "Difference", "Cost", "ValueDifference"];
  const rows = countRows(sess).map((r) => [r.l.sku, r.name, r.cat, r.l.noTrack ? "not tracked" : r.l.sys, r.l.counted, r.diff === null ? "" : r.diff, r.p ? money(r.p.cost) : "", r.val === null ? "" : money(r.val)].map(csvCell).join(","));
  download(`stock-count-${stamp()}.csv`, [head.map(csvCell).join(","), ...rows].join("\n"), "text/csv");
}
function printCount(sess) {
  const rows = countRows(sess).sort((a, b) => Math.abs(b.val || 0) - Math.abs(a.val || 0));
  els.printRoot.innerHTML = `<article class="quote-doc"><div class="q-head"><div><strong class="q-store">${esc(state.settings.storeName)}</strong><div>Stock count: ${esc(sess.name)}</div><div>Area: ${esc(scopeLabel(sess.scope))}</div></div><div class="q-title"><div>${esc(new Date(sess.startedAt).toLocaleDateString("en-BS"))}</div><div>Status: ${esc(sess.status)}</div></div></div>
    <table><thead><tr><th>SKU</th><th>Item</th><th class="num">System</th><th class="num">Counted</th><th class="num">Diff</th><th class="num">Value</th></tr></thead><tbody>${rows.map((r) => `<tr><td>${esc(r.l.sku)}</td><td>${esc(r.name)}</td><td class="num">${r.l.noTrack ? "-" : esc(r.l.sys)}</td><td class="num">${esc(r.l.counted)}</td><td class="num">${r.diff === null ? "new" : r.diff}</td><td class="num">${r.val === null ? "" : "$" + money(r.val)}</td></tr>`).join("")}</tbody></table></article>`;
  document.getElementById("pageStyle").textContent = "@page{size:letter;margin:.5in}";
  document.documentElement.classList.add("sheet-print");
  window.print();
}
function saveCountLine(mode) {
  const sess = openCount(), p = state.products.find((x) => x.sku === cntCurrent);
  const inp = document.getElementById("cntQty");
  if (!sess || !p || !inp || inp.value === "") return;
  const v = r3(Number(inp.value));
  if (!(v >= 0) || !qtyOk(p, v)) return alert(p.unit ? "Enter a quantity of 0 or more." : "This item is counted in whole numbers.");
  if (USE_SERVER) { serverCountLine(sess, p.sku, v, mode); return; }
  const old = sess.lines[p.sku];
  const base = mode === "add" && old ? old.counted : 0;
  sess.lines[p.sku] = { sku: p.sku, counted: r3(base + v), sys: mode === "add" && old ? old.sys : p.stock, noTrack: mode === "add" && old ? old.noTrack : !!p.noTrack, at: new Date().toISOString(), by: session.name };
  cntCurrent = null; cntChoices = [];
  saveState(); renderCountTab();
}
function applyCount(sess, zero) {
  if (USE_SERVER) { serverApplyCount(sess, zero); return; }
  let n = 0, units = 0, val = 0;
  countRows(sess).forEach(({ l, p }) => {
    if (!p) return;
    l.before = p.stock;
    if (l.noTrack) { p.stock = l.counted; p.noTrack = false; }
    else { p.stock = r3(Math.max(0, p.stock + (l.counted - l.sys))); }
    l.after = p.stock;
    const d = r3(l.after - l.before); if (d) { n++; units += d; val += d * (p.cost || 0); }
  });
  if (zero) state.products.filter((p) => inScope(p, sess.scope) && !sess.lines[p.sku]).forEach((p) => { p.stock = 0; p.noTrack = false; });
  sess.status = "applied"; sess.appliedAt = new Date().toISOString(); sess.appliedBy = session.name;
  audit("stock count applied", `${sess.name}: ${n} items changed, net ${r3(units)} units, $${money(val)} at cost${zero ? ", uncounted set to 0" : ""}`);
  cntCurrent = null; cntReview = false;
  saveState(); renderStock(); renderInventory(); renderProducts();
}

function renderReceiveTab() {
  const box = document.getElementById("stab-receive");
  const cur = rcvCurrent ? state.products.find((p) => p.sku === rcvCurrent) : null;
  const total = r2(rcvDraft.lines.reduce((a, l) => a + l.qty * l.cost, 0));
  box.innerHTML = `<h3>Receive a delivery</h3>
    <div class="toolbar"><input id="rcvSupplier" placeholder="Supplier" value="${esc(rcvDraft.supplier)}" /><input id="rcvRef" placeholder="Invoice or packing slip no." value="${esc(rcvDraft.ref)}" /></div>
    <div class="toolbar"><input id="rcvFind" placeholder="Scan or type item number, UPC, lookup code or name, then Enter" autocomplete="off" /></div>
    ${choiceBtns(rcvChoices, "data-rcvpick")}
    ${cur ? `<div class="count-card"><strong>${esc(cur.name)}</strong><div class="hint">${esc(cur.sku)} &middot; on hand: ${cur.noTrack ? "not tracked" : esc(cur.stock)} &middot; cost now $${money(cur.cost)}</div>
      <div class="toolbar"><input id="rcvQty" type="number" min="0" step="${cur.unit ? "any" : "1"}" placeholder="Quantity received" /><input id="rcvCost" type="number" min="0" step="0.001" placeholder="Unit cost" value="${cur.cost ? esc(cur.cost) : ""}" /><button id="rcvAdd" class="primary" type="button">Add line</button></div></div>` : ""}
    ${rcvDraft.lines.length ? `<div class="table-wrap"><table class="data-table"><thead><tr><th>Item</th><th>Qty</th><th>Unit cost</th><th>Line</th><th></th></tr></thead><tbody>${rcvDraft.lines.map((l, i) => `<tr><td>${esc(l.name)}${l.untracked ? " <small>(not tracked: count it to start tracking)</small>" : ""}</td><td>${esc(l.qty)}</td><td>$${money(l.cost)}</td><td>$${money(l.qty * l.cost)}</td><td><button type="button" class="link-btn danger" data-rcvdel="${i}">Remove</button></td></tr>`).join("")}</tbody></table></div>
    ${USE_SERVER ? `<div class="count-card"><label class="inline"><input type="checkbox" id="rcvMakeBill" ${rcvDraft.makeBill ? "checked" : ""}> Create the supplier bill with this delivery</label>
      ${rcvDraft.makeBill ? `<div class="toolbar"><label>VAT on the invoice ($)<input id="rcvVat" type="number" min="0" step="0.01" value="${esc(rcvDraft.vat)}" placeholder="0.00"></label>
        <label>Freight or other charges before VAT ($)<input id="rcvOther" type="number" min="0" step="0.01" value="${esc(rcvDraft.other)}" placeholder="0.00"></label>
        <label class="inline"><input type="checkbox" id="rcvPaidNow" ${rcvDraft.paidNow ? "checked" : ""}> Paid today by</label>
        <select id="rcvPaidMethod">${["Cash", "Card", "Cheque", "Transfer"].map((m) => `<option ${m === rcvDraft.paidMethod ? "selected" : ""}>${m}</option>`).join("")}</select></div>
        <p class="hint">Bill = the lines at cost${rcvDraft.other ? " + other charges" : ""} + VAT = $${money(total + (Number(rcvDraft.other) || 0) + (Number(rcvDraft.vat) || 0))}. It needs a supplier name, and the invoice number above so the same invoice cannot be entered twice.</p>` : ""}</div>` : ""}
    <div class="toolbar"><strong>Total at cost: $${money(total)}</strong><button id="rcvPost" class="primary" type="button">Post delivery to stock</button></div>` : ""}
    ${state.receipts.length ? `<h3>Recent deliveries</h3><div class="table-wrap"><table class="data-table"><thead><tr><th>Date</th><th>Supplier</th><th>Reference</th><th>Lines</th><th>Total</th><th>By</th>${USE_SERVER ? "<th>Bill</th>" : ""}</tr></thead><tbody>${state.receipts.slice(-10).reverse().map((r) => `<tr><td>${esc(new Date(r.at).toLocaleDateString("en-BS"))}</td><td>${esc(r.supplier)}</td><td>${esc(r.ref)}</td><td>${r.lines.length}</td><td>$${money(r.total)}</td><td>${esc(r.by)}</td>${USE_SERVER ? `<td>${esc(r.bill || "")}</td>` : ""}</tr>`).join("")}</tbody></table></div>` : ""}`;
  document.getElementById(cur ? "rcvQty" : "rcvFind").focus();
}
function addReceiveLine() {
  const p = state.products.find((x) => x.sku === rcvCurrent);
  const q = r3(Number(document.getElementById("rcvQty").value)), cost = r2(Number(document.getElementById("rcvCost").value) || 0);
  if (!p || !(q > 0) || !qtyOk(p, q)) return alert(p && !p.unit ? "Enter a whole number of units received." : "Enter the quantity received.");
  rcvDraft.lines.push({ sku: p.sku, name: p.name, qty: q, cost, untracked: !!p.noTrack });
  rcvCurrent = null; rcvChoices = [];
  renderReceiveTab();
}
function postDelivery() {
  if (!rcvDraft.lines.length) return;
  if (USE_SERVER) { serverPostDelivery(); return; }
  rcvDraft.lines.forEach((l) => {
    const p = state.products.find((x) => x.sku === l.sku);
    if (!p) return;
    if (!p.noTrack) {
      if (l.cost > 0) p.cost = p.stock > 0 ? r2((p.stock * (p.cost || 0) + l.qty * l.cost) / (p.stock + l.qty)) : l.cost;
      p.stock = r3(p.stock + l.qty);
    } else if (l.cost > 0) p.cost = l.cost;
  });
  const total = r2(rcvDraft.lines.reduce((a, l) => a + l.qty * l.cost, 0));
  state.receipts.push({ id: `D${Date.now()}`, at: new Date().toISOString(), by: session.name, supplier: rcvDraft.supplier, ref: rcvDraft.ref, lines: rcvDraft.lines.map((l) => ({ ...l })), total });
  audit("delivery received", `${rcvDraft.supplier || "?"} ${rcvDraft.ref || ""}: ${rcvDraft.lines.length} lines, $${money(total)}`);
  rcvDraft.lines = []; rcvDraft.supplier = ""; rcvDraft.ref = "";
  saveState(); renderReceiveTab(); renderInventory(); renderProducts();
}

let lowLevel = 5, lowDept = "All";
function lowItems() {
  return state.products.filter((p) => !p.noTrack && p.stock <= lowLevel && (lowDept === "All" || p.category === lowDept))
    .sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
}
function renderLowTab() {
  const box = document.getElementById("stab-low");
  const list = lowItems();
  box.innerHTML = `<h3>Low stock</h3>
    <div class="toolbar"><label class="inline">Show items with this many or fewer <input id="lowLevel" type="number" min="0" step="1" value="${lowLevel}" style="width:70px" /></label>
      <select id="lowDept">${categories().map((x) => `<option value="${esc(x)}" ${x === lowDept ? "selected" : ""}>${esc(x)}</option>`).join("")}</select>
      <button id="lowCsv" class="ghost" type="button">CSV</button></div>
    <p class="hint">${list.length} tracked items. ${state.products.filter((p) => p.noTrack).length} items are not tracked yet and will not appear here until they are counted.</p>
    <div class="table-wrap"><table class="data-table"><thead><tr><th>SKU</th><th>Item</th><th>Department</th><th>On hand</th><th>Cost</th></tr></thead><tbody>${list.slice(0, 300).map((p) => `<tr><td>${esc(p.sku)}</td><td>${esc(p.name)}</td><td>${esc(p.category)}</td><td class="low">${esc(p.stock)}</td><td>$${money(p.cost)}</td></tr>`).join("")}</tbody></table></div>
    ${list.length > 300 ? `<p class="hint">Showing 300 of ${list.length}. Use the CSV for the full list.</p>` : ""}`;
}

const stockView = document.getElementById("view-stock");
stockView.addEventListener("click", (e) => {
  const t = e.target.closest("button");
  if (!t) return;
  if (t.dataset.stab) { stockTab = t.dataset.stab; if (USE_SERVER) refreshStock().then(renderStock).catch(() => {}); return renderStock(); }
  if (t.id === "cntStart") {
    const name = document.getElementById("cntName").value.trim() || "Count";
    if (USE_SERVER) { serverStartCount(name, document.getElementById("cntScope").value, document.getElementById("cntBlind").checked); return; }
    state.counts.push({ id: `C${Date.now()}`, name, scope: document.getElementById("cntScope").value, blind: document.getElementById("cntBlind").checked, startedAt: new Date().toISOString(), startedBy: session.name, status: "open", lines: {} });
    audit("stock count started", name); saveState(); cntReview = false; cntCurrent = null; return renderCountTab();
  }
  const sess = openCount();
  if (t.dataset.cntpick) { cntCurrent = t.dataset.cntpick; cntChoices = []; return renderCountTab(); }
  if (t.dataset.cnt) return saveCountLine(t.dataset.cnt);
  if (t.id === "cntReviewBtn") { cntReview = true; if (USE_SERVER) refreshStock().then(renderCountTab).catch(() => {}); return renderCountTab(); }
  if (t.id === "cntBack") { cntReview = false; return renderCountTab(); }
  if (t.id === "cntPrint" && sess) return printCount(sess);
  if (t.id === "cntCsv" && sess) return countCSV(sess);
  if (t.id === "cntCancel" && sess) { if (confirm("Discard this count? Nothing will be changed in stock.")) { if (USE_SERVER) { serverDiscardCount(sess); return; } sess.status = "discarded"; audit("stock count discarded", sess.name); saveState(); cntReview = false; renderCountTab(); } return; }
  if (t.id === "cntApply" && sess) {
    const zero = document.getElementById("cntZero").checked;
    const inS = state.products.filter((p) => inScope(p, sess.scope)), unc = inS.filter((p) => !sess.lines[p.sku]).length;
    if (!isManager()) return alert("A manager must apply the count.");
    if (zero && !confirm(`This sets ${unc} uncounted items to 0 on hand. Are you sure the whole area was counted?`)) return;
    if (confirm(`Apply "${sess.name}" to stock now?`)) applyCount(sess, zero);
    return;
  }
  if (t.dataset.sessprint || t.dataset.sesscsv) {
    const x = state.counts.find((c) => c.id === (t.dataset.sessprint || t.dataset.sesscsv));
    if (x) return t.dataset.sessprint ? printCount(x) : countCSV(x);
  }
  if (t.dataset.rcvpick) { rcvCurrent = t.dataset.rcvpick; rcvChoices = []; return renderReceiveTab(); }
  if (t.id === "rcvAdd") return addReceiveLine();
  if (t.dataset.rcvdel) { rcvDraft.lines.splice(Number(t.dataset.rcvdel), 1); return renderReceiveTab(); }
  if (t.id === "rcvPost") return postDelivery();
  if (t.id === "lowCsv") {
    const head = ["SKU", "Name", "Department", "OnHand", "Cost"];
    download(`low-stock-${stamp()}.csv`, [head.map(csvCell).join(","), ...lowItems().map((p) => [p.sku, p.name, p.category, p.stock, money(p.cost)].map(csvCell).join(","))].join("\n"), "text/csv");
  }
});
stockView.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  const id = e.target.id;
  if (id === "cntFind") { const r = stockFind(e.target.value); const sess = openCount();
    if (r.match) { if (sess.scope !== STOCK_ALL && !inScope(r.match, sess.scope) && !confirm(`${r.match.name} is not in this count's area. Count it anyway?`)) return; cntCurrent = r.match.sku; cntChoices = []; } else { cntChoices = r.list; if (!r.list.length) alert("No item found."); }
    renderCountTab(); }
  else if (id === "cntQty") saveCountLine("set");
  else if (id === "rcvFind") { const r = stockFind(e.target.value); if (r.match) { rcvCurrent = r.match.sku; rcvChoices = []; } else { rcvChoices = r.list; if (!r.list.length) alert("No item found."); } renderReceiveTab(); }
  else if (id === "rcvQty" || id === "rcvCost") addReceiveLine();
});
stockView.addEventListener("input", (e) => {
  if (e.target.id === "rcvSupplier") rcvDraft.supplier = e.target.value;
  if (e.target.id === "rcvRef") rcvDraft.ref = e.target.value;
  if (e.target.id === "rcvVat") rcvDraft.vat = e.target.value;
  if (e.target.id === "rcvOther") { rcvDraft.other = e.target.value; }
});
stockView.addEventListener("change", (e) => {
  if (e.target.id === "rcvMakeBill") { rcvDraft.makeBill = e.target.checked; renderReceiveTab(); }
  if (e.target.id === "rcvPaidNow") rcvDraft.paidNow = e.target.checked;
  if (e.target.id === "rcvPaidMethod") rcvDraft.paidMethod = e.target.value;
  if (e.target.id === "rcvOther") renderReceiveTab(); // the bill total shown under the box follows it
  if (e.target.id === "lowLevel") { lowLevel = Math.max(0, Number(e.target.value) || 0); renderLowTab(); }
  if (e.target.id === "lowDept") { lowDept = e.target.value; renderLowTab(); }
});
// ---------- Layaway ----------
const layPaid = (l) => r2(l.payments.reduce((a, p) => a + p.amount, 0));
const layBal = (l) => r2(l.total - layPaid(l));
const layStatus = (l) => (l.status === "open" && l.due < todayStr() ? "overdue" : l.status);

function layawayForm() {
  if (!cart.items.length) return alert("Add the items to the sale first, then click Layaway.");
  if (!currentShift()) { switchView("drawer"); return alert("Open the cash drawer first, because a deposit is taken now."); }
  const t = cartTotals(), pol = state.layawayPolicy;
  const cust = state.customers.find((x) => x.id === cart.customerId) || {};
  const walkin = cart.customerId === "c1";
  const minDep = r2(Math.ceil(t.total * pol.depositPct) / 100);
  openModal(`<h3>New layaway</h3>
    <form class="stack-form" id="layForm">
      <label>Customer name<input name="who" value="${esc(walkin ? "" : cust.name || "")}" required></label>
      <label>Phone<input name="phone" value="${esc(walkin ? "" : cust.phone || "")}" required></label>
      <label>Hold for (days)<input name="days" type="number" min="1" max="365" step="1" value="${esc(pol.termDays)}" required></label>
      <div class="change-due">Total $${money(t.total)}. Minimum deposit ${esc(pol.depositPct)}% = $${money(minDep)}</div>
      <label>Deposit now<input name="dep" type="number" min="0.01" step="0.01" value="${money(minDep)}" required></label>
      <label>Paid by<select name="method"><option>Cash</option><option>Card</option></select></label>
      <label>Cash received (if cash)<input name="cashIn" type="number" min="0" step="0.01"></label>
      <label>Notes<input name="notes" placeholder="Job name, pickup person"></label>
      <p class="hint">The items are set aside and taken out of stock now. A tax invoice is issued when the layaway is completed.</p>
      <div class="modal-actions"><button type="button" class="ghost" id="modalCancel">Cancel</button><button class="primary" type="submit">Take deposit</button></div>
    </form>`);
  document.getElementById("modalCancel").onclick = closeModal;
  document.getElementById("layForm").onsubmit = (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const dep = r2(fd.get("dep")), method = String(fd.get("method"));
    if (dep < minDep - 0.004) return alert(`The minimum deposit is $${money(minDep)}.`);
    if (dep >= t.total) return alert("That pays the whole amount. Use the normal Cash or Card payment instead.");
    const pay = { at: new Date().toISOString(), by: session.name, method, amount: dep };
    if (method === "Cash") {
      const inn = r2(fd.get("cashIn") || dep);
      if (inn < dep) return alert("Cash received is less than the deposit.");
      pay.tendered = inn; pay.change = r2(inn - dep);
    }
    if (USE_SERVER) { serverCreateLayaway(t, fd, dep, method); return; }
    const st = state.settings;
    const l = { no: `L-${state.layawaySeq}`, at: pay.at, by: session.name, customerId: walkin ? "" : cart.customerId, who: String(fd.get("who")).trim(), phone: String(fd.get("phone")).trim(),
      bin: walkin ? "" : (cust.bin || ""), items: cart.items.map((i) => ({ ...i })), subtotal: t.subtotal, vat: t.vat, discount: t.discount, total: t.total,
      due: addDays(Math.min(365, Math.max(1, Math.floor(Number(fd.get("days")) || pol.termDays)))), notes: String(fd.get("notes")).trim(), payments: [pay], status: "open",
      store: { storeName: st.storeName, addr1: st.addr1, phone: st.phone, vatNo: st.vatNo } };
    state.layawaySeq += 1;
    l.items.forEach((line) => { const p = state.products.find((x) => x.sku === line.sku); if (p && !p.noTrack) p.stock = r3(Math.max(0, p.stock - line.qty)); });
    state.layaways.push(l);
    audit("layaway created", `${l.no} ${l.who} total $${money(l.total)} deposit $${money(dep)}`);
    resetCart(); saveState(); closeModal(); renderCart(); renderProducts();
    printLayaway(l, 0);
  };
}

function printLayaway(l, payIdx) {
  const pol = state.layawayPolicy, st = l.store || state.settings;
  const row = (a, b) => `<div class="row"><span>${a}</span><span>${b}</span></div>`;
  const first = payIdx === 0;
  const pays = payIdx === null ? l.payments : [l.payments[payIdx]];
  els.printRoot.innerHTML = `<article class="receipt">
    <div class="center store">${esc(st.storeName)}</div><div class="center">${esc(st.addr1)}</div><div class="center">${esc(st.phone)}</div>
    <hr class="dash" /><div class="center bold">${payIdx === null ? "LAYAWAY STATEMENT" : first ? "LAYAWAY AGREEMENT" : "LAYAWAY PAYMENT"}</div>
    ${row("Layaway", esc(l.no))}${row("Date", esc(new Date(l.at).toLocaleDateString("en-BS")))}${row("Customer", esc(l.who))}${row("Phone", esc(l.phone))}${row("Collect by", esc(l.due))}
    <hr class="dash" />
    ${l.items.map((i) => row(`${esc(i.qty)}${i.unit ? " " + esc(i.unit) : ""} x ${esc(i.name)}`, "$" + money(lineAmounts(i).incVat))).join("")}
    <hr class="dash" />
    ${row(taxConfig().legacy ? "Subtotal ex VAT" : "Subtotal before tax", "$" + money(l.subtotal))}${taxRows(l, row, "VAT 10%")}${l.discount ? row("Discount", "-$" + money(l.discount)) + row("VAT in total after discount", "$" + money(netVat(l))) : ""}
    <div class="row bold"><span>TOTAL BSD</span><span>$${money(l.total)}</span></div>
    <hr class="dash" />
    ${pays.map((p) => row(`${esc(new Date(p.at).toLocaleDateString("en-BS"))} ${esc(p.method)}`, "$" + money(p.amount)) + (p.tendered !== undefined && p.change ? row("Cash tendered / change", `$${money(p.tendered)} / $${money(p.change)}`) : "")).join("")}
    <div class="row bold"><span>PAID TO DATE</span><span>$${money(layPaid(l))}</span></div>
    <div class="row bold"><span>BALANCE OWING</span><span>$${money(layBal(l))}</span></div>
    <hr class="dash" />
    <div class="tiny">Items are held until ${esc(l.due)}. The balance must be paid in full to collect them. If cancelled, ${esc(pol.cancelFeePct)}% of the amount paid is kept as a fee and the rest is refunded. This is not a tax invoice; one is issued when the layaway is completed.</div>
    ${first ? '<div class="tiny">Customer signature: ______________________</div>' : ""}
    <div class="tiny">Served by ${esc(l.by)}</div></article>`;
  window.print();
}

function layawayPayForm(l) {
  if (!currentShift()) { switchView("drawer"); return alert("Open the cash drawer first."); }
  const bal = layBal(l);
  openModal(`<h3>Payment on ${esc(l.no)}</h3><form class="stack-form" id="layPayForm">
    <div class="change-due">Balance owing $${money(bal)}</div>
    <label>Amount<input name="amt" type="number" min="0.01" max="${bal}" step="0.01" value="${money(bal)}" required></label>
    <label>Paid by<select name="method"><option>Cash</option><option>Card</option></select></label>
    <label>Cash received (if cash)<input name="cashIn" type="number" min="0" step="0.01"></label>
    <div class="modal-actions"><button type="button" class="ghost" id="modalCancel">Cancel</button><button class="primary" type="submit">Take payment</button></div></form>`);
  document.getElementById("modalCancel").onclick = closeModal;
  document.getElementById("layPayForm").onsubmit = (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const amt = r2(fd.get("amt")), method = String(fd.get("method"));
    if (!(amt > 0) || amt > bal + 0.004) return alert(`Enter an amount up to $${money(bal)}.`);
    const pay = { at: new Date().toISOString(), by: session.name, method, amount: amt };
    if (method === "Cash") { const inn = r2(fd.get("cashIn") || amt); if (inn < amt) return alert("Cash received is less than the payment."); pay.tendered = inn; pay.change = r2(inn - amt); }
    if (USE_SERVER) { serverLayawayPayment(l, amt, method, method === "Cash" ? pay.tendered : undefined); return; }
    l.payments.push(pay);
    audit("layaway payment", `${l.no} $${money(amt)} ${method}`);
    saveState(); closeModal(); renderLayaway();
    if (layBal(l) <= 0.004) completeLayaway(l); else printLayaway(l, l.payments.length - 1);
  };
}

function completeLayaway(l) {
  if (!confirm(`${l.no} is paid in full. Complete it and hand over the items now?`)) return;
  if (USE_SERVER) { serverCompleteLayaway(l); return; }
  const sale = { receiptNo: nextTicket(), at: new Date().toISOString(), cashier: session.name, customerName: l.who, customerId: l.customerId || "c1", bin: l.bin || "",
    items: l.items.map((i) => ({ ...i })), subtotal: l.subtotal, vat: l.vat, discount: l.discount, total: l.total, tender: "Layaway",
    payments: l.payments.map((p) => ({ method: p.method, amount: p.amount, earlier: true, ref: l.no, at: p.at })), tendered: l.total, change: 0, layawayNo: l.no, store: { ...state.settings } };
  state.seq += 1;
  state.sales.push(sale);
  l.status = "completed"; l.saleReceipt = sale.receiptNo; l.completedAt = sale.at;
  audit("layaway completed", `${l.no} -> ${sale.receiptNo}`);
  saveState(); renderLayaway();
  printSale(sale);
}

function layawayCancelForm(l) {
  if (!isManager()) return alert("A manager must cancel a layaway.");
  if (!currentShift()) { switchView("drawer"); return alert("Open the cash drawer first, because a refund may be paid in cash."); }
  const paid = layPaid(l), fee0 = r2(paid * state.layawayPolicy.cancelFeePct / 100);
  openModal(`<h3>Cancel ${esc(l.no)}</h3><form class="stack-form" id="layCancelForm">
    <div class="change-due">Paid so far $${money(paid)}</div>
    <label>Cancellation fee kept<input name="fee" type="number" min="0" max="${paid}" step="0.01" value="${money(fee0)}"></label>
    <div class="change-due" id="layRefund">Refund $${money(paid - fee0)}</div>
    <p class="hint">The refund goes back the way it was paid. The items return to stock.</p>
    <div class="modal-actions"><button type="button" class="ghost" id="modalCancel">Back</button><button class="primary" type="submit">Cancel layaway</button></div></form>`);
  document.getElementById("modalCancel").onclick = closeModal;
  const f = document.getElementById("layCancelForm");
  f.elements.fee.oninput = () => { document.getElementById("layRefund").textContent = `Refund $${money(Math.max(0, paid - (Number(f.elements.fee.value) || 0)))}`; };
  f.onsubmit = (e) => {
    e.preventDefault();
    const fee = Math.min(paid, Math.max(0, r2(f.elements.fee.value))), refund = r2(paid - fee);
    if (USE_SERVER) { serverCancelLayaway(l, fee, ""); return; }
    const pay = refund > 0 ? splitRefund({ payments: l.payments, total: paid, tender: "" }, refund) : [];
    l.cancel = { at: new Date().toISOString(), by: session.name, fee, refund, reason: "", pay };
    l.status = "cancelled";
    l.items.forEach((line) => { const p = state.products.find((x) => x.sku === line.sku); if (p && !p.noTrack) p.stock = r3(p.stock + line.qty); });
    audit("layaway cancelled", `${l.no} refund $${money(refund)} fee $${money(fee)}`);
    saveState(); closeModal(); renderLayaway(); renderProducts();
    els.printRoot.innerHTML = `<article class="receipt"><div class="center store">${esc(state.settings.storeName)}</div><div class="center bold">LAYAWAY CANCELLED ${esc(l.no)}</div><div class="center">${esc(l.who)}</div><hr class="dash" />
      <div class="row"><span>Paid</span><span>$${money(paid)}</span></div><div class="row"><span>Fee kept</span><span>$${money(fee)}</span></div>
      ${pay.map((p) => `<div class="row"><span>Refund ${esc(p.method)}</span><span>$${money(p.amount)}</span></div>`).join("")}<div class="tiny">Customer signature: ______________________</div></article>`;
    window.print();
  };
}

function renderLayaway() {
  const pol = state.layawayPolicy, mgr = isManager();
  document.getElementById("layaPolicy").innerHTML = `<span class="hint">Policy:</span>
    <label class="inline">Min deposit % <input id="layDep" type="number" min="0" max="99" step="1" value="${esc(pol.depositPct)}" style="width:64px" ${mgr ? "" : "disabled"}></label>
    <label class="inline">Hold days <input id="layDays" type="number" min="1" max="365" step="1" value="${esc(pol.termDays)}" style="width:64px" ${mgr ? "" : "disabled"}></label>
    <label class="inline">Cancel fee % <input id="layFee" type="number" min="0" max="100" step="1" value="${esc(pol.cancelFeePct)}" style="width:64px" ${mgr ? "" : "disabled"}></label>`;
  const q = document.getElementById("layaSearch").value.trim(), f = document.getElementById("layaFilter").value;
  const list = state.layaways.slice().reverse().filter((l) => tokensMatch(`${l.no} ${l.who} ${l.phone} ${l.notes}`, q) && (f === "all" ? true : f === "active" ? ["open", "overdue"].includes(layStatus(l)) : layStatus(l) === f));
  document.getElementById("layawayBody").innerHTML = list.slice(0, 200).map((l) => {
    const st = layStatus(l);
    return `<tr class="${st === "cancelled" ? "void-row" : ""}"><td>${esc(l.no)}</td><td>${esc(l.who)}<br><small>${esc(l.phone)}</small></td><td>$${money(l.total)}</td><td>$${money(layPaid(l))}</td><td class="${layBal(l) > 0 && st !== "cancelled" ? "low" : ""}">$${money(layBal(l))}</td><td>${esc(l.due)}</td><td><strong>${esc(st)}</strong>${l.saleReceipt ? " " + esc(l.saleReceipt) : ""}</td>
      <td><button type="button" class="link-btn" data-layprint="${esc(l.no)}">Statement</button>
      ${["open", "overdue"].includes(st) ? `<button type="button" class="link-btn" data-laypay="${esc(l.no)}">Payment</button>${mgr ? ` <button type="button" class="link-btn" data-layext="${esc(l.no)}">Extend</button> <button type="button" class="link-btn danger" data-laycancel="${esc(l.no)}">Cancel</button>` : ""}` : ""}</td></tr>`;
  }).join("") || `<tr><td colspan="8" class="more-note">No layaways. Build the items on the Register, choose the customer, then click Layaway.</td></tr>`;
}
document.getElementById("layawayBtn").onclick = layawayForm;
document.getElementById("layaSearch").oninput = renderLayaway;
document.getElementById("layaFilter").onchange = renderLayaway;
document.getElementById("layaPolicy").addEventListener("change", (e) => {
  if (!isManager()) return;
  const map = { layDep: "depositPct", layDays: "termDays", layFee: "cancelFeePct" };
  if (map[e.target.id]) {
    state.layawayPolicy[map[e.target.id]] = Math.max(0, Number(e.target.value) || 0);
    if (USE_SERVER) { serverSaveLayawayPolicy(); return; }
    audit("layaway policy changed", `${map[e.target.id]} ${e.target.value}`); saveState();
  }
});
document.getElementById("layawayBody").addEventListener("click", (e) => {
  const t = e.target.closest("button");
  if (!t) return;
  const no = t.dataset.layprint || t.dataset.laypay || t.dataset.layext || t.dataset.laycancel;
  const l = state.layaways.find((x) => x.no === no);
  if (!l) return;
  if (t.dataset.layprint) printLayaway(l, null);
  else if (t.dataset.laypay) layawayPayForm(l);
  else if (t.dataset.laycancel) layawayCancelForm(l);
  else if (t.dataset.layext && isManager()) {
    const d = Math.floor(Number(prompt(`Extend ${l.no} by how many days from today?`, "14")));
    if (d > 0 && d <= 365) {
      if (USE_SERVER) { serverExtendLayaway(l, d); return; }
      l.due = addDays(d); audit("layaway extended", `${l.no} to ${l.due}`); saveState(); renderLayaway();
    }
  }
});
// ---------- Reports ----------
let repTab = "eod", lastRep = null;
const dayStr = (iso) => new Date(iso).toLocaleDateString("en-CA");
function netEx(o) { const g = o.subtotal + o.vat; return r2(g > 0 ? o.subtotal * (o.total / g) : o.subtotal); }
function netVat(o) { return r2(o.total - netEx(o)); }
const fm = (v) => (v < 0 ? "-" : "") + "$" + money(Math.abs(v));

function presetRange(p) {
  const now = new Date(), f = (d) => d.toLocaleDateString("en-CA");
  const y = now.getFullYear(), m = now.getMonth(), d = now.getDate();
  if (p === "today") return [f(now), f(now)];
  if (p === "yesterday") { const t = new Date(y, m, d - 1); return [f(t), f(t)]; }
  if (p === "week") return [f(new Date(y, m, d - ((now.getDay() + 6) % 7))), f(now)];
  if (p === "7") return [f(new Date(y, m, d - 6)), f(now)];
  if (p === "30") return [f(new Date(y, m, d - 29)), f(now)];
  if (p === "lastmonth") return [f(new Date(y, m - 1, 1)), f(new Date(y, m, 0))];
  if (p === "year") return [f(new Date(y, 0, 1)), f(now)];
  return [f(new Date(y, m, 1)), f(now)];
}
function renderReportsView() {
  document.querySelectorAll("[data-rtab]").forEach((b) => b.classList.toggle("active", b.dataset.rtab === repTab));
  document.getElementById("rep-eod").classList.toggle("hidden", repTab !== "eod");
  document.getElementById("rep-range").classList.toggle("hidden", repTab === "eod");
  if (repTab === "eod") return renderReport();
  const fromEl = document.getElementById("repFrom"), toEl = document.getElementById("repTo");
  if (!fromEl.value) { [fromEl.value, toEl.value] = presetRange("month"); }
  document.getElementById("repGroup").classList.toggle("hidden", repTab !== "sales");
  document.getElementById("repSort").classList.toggle("hidden", repTab !== "items");
  ["repPreset", "repFrom", "repTo"].forEach((id) => document.getElementById(id).classList.toggle("hidden", repTab === "stockval"));
  renderRep();
}

function repFacts(from, to) {
  const inR = (iso) => { const d = dayStr(iso); return d >= from && d <= to; };
  const out = [];
  const mk = (sale, l, sign, at) => {
    const src = sale.items.find((x) => x.sku === l.sku) || l;
    const p = state.products.find((x) => x.sku === l.sku);
    const a = lineAmounts(l), g = sale.subtotal + sale.vat, ratio = (g > 0 ? sale.total / g : 1) * sign;
    out.push({ at, sign, sku: l.sku, name: l.name, cat: src.cat || p?.category || "Unknown", qty: l.qty * sign, ex: a.exVat * ratio, vat: a.vat * ratio, exempt: window.POSTax.classRate(taxConfig(), window.POSTax.lineClass(l)) === 0, cost: (src.cost ?? p?.cost ?? 0) * l.qty * sign, noCost: (src.cost ?? p?.cost ?? 0) === 0 });
  };
  state.sales.forEach((sl) => {
    if (inR(sl.at)) sl.items.forEach((l) => mk(sl, l, 1, sl.at));
    (sl.returns || []).forEach((r) => { if (inR(r.at)) r.lines.forEach((l) => mk(sl, l, -1, r.at)); });
    if (sl.voided && sl.voidedAt && inR(sl.voidedAt)) sl.items.forEach((l) => mk(sl, l, -1, sl.voidedAt));
  });
  return out;
}
function repActiveDays(from, to) {
  const days = new Set(), add = (iso) => { const d = dayStr(iso); if (d >= from && d <= to) days.add(d); };
  state.sales.forEach((sl) => { add(sl.at); (sl.returns || []).forEach((r) => add(r.at)); if (sl.voided && sl.voidedAt) add(sl.voidedAt); });
  state.layaways.forEach((l) => { l.payments.forEach((p) => add(p.at)); if (l.cancel) add(l.cancel.at); });
  return [...days].sort();
}
const group = (facts, keyFn) => { const m = new Map(); facts.forEach((f) => { const k = keyFn(f), a = m.get(k) || { qty: 0, ex: 0, cost: 0, vat: 0, name: f.name, cat: f.cat, sku: f.sku }; a.qty += f.qty; a.ex += f.ex; a.cost += f.cost; a.vat += f.vat; m.set(k, a); }); return m; };
const pct = (a, b) => (b ? Math.round(a / b * 1000) / 10 : 0);

function buildRep(tab, from, to) {
  const facts = tab === "sales" || tab === "stockval" ? [] : repFacts(from, to);
  if (tab === "sales") {
    const grp = document.getElementById("repGroup").value, b = new Map();
    repActiveDays(from, to).forEach((d) => {
      const r = reportData(d), k = grp === "month" ? d.slice(0, 7) : d;
      const a = b.get(k) || [0, 0, 0, 0, 0, 0, 0, 0, 0];
      [r.count, r.subtotal, r.vat, r.discount, r.total, r.cashTotal, r.cardTotal, r.retTotal + r.voidTotal, r.layInTotal].forEach((v, i) => { a[i] += v; });
      b.set(k, a);
    });
    const rows = [...b].sort((x, y) => (x[0] < y[0] ? -1 : 1)).map(([k, a]) => [k, ...a.map((v, i) => (i === 0 ? v : r2(v)))]);
    const foot = ["Total", ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => r2(rows.reduce((t, r) => t + r[i], 0)))];
    foot[1] = rows.reduce((t, r) => t + r[1], 0);
    return { title: "Sales", head: ["Period", "Sales", "Net ex VAT", "VAT", "Discounts given", "Net total", "Cash", "Card", "Returns and voids", "Layaway payments in"], types: "tnmmmmmmmm", rows, foot,
      note: "Net figures are after returns and voids on the day they happened. Cash and card include layaway payments on the day taken. A layaway counts as a sale on the day it is completed." };
  }
  if (tab === "dept") {
    const g = [...group(facts, (f) => f.cat)].filter(([, x]) => Math.abs(x.qty) > 0.0005 || Math.abs(x.ex) > 0.004).sort((a, b) => b[1].ex - a[1].ex);
    const tot = g.reduce((a, [, x]) => a + x.ex, 0), tc = g.reduce((a, [, x]) => a + x.cost, 0);
    return { title: "Sales by department", head: ["Department", "Units", "Net sales ex VAT", "Cost", "Profit", "Margin %", "Share %"], types: "tnmmmpp",
      rows: g.map(([k, x]) => [k, r3(x.qty), r2(x.ex), r2(x.cost), r2(x.ex - x.cost), pct(x.ex - x.cost, x.ex), pct(x.ex, tot)]),
      foot: ["Total", r3(g.reduce((a, [, x]) => a + x.qty, 0)), r2(tot), r2(tc), r2(tot - tc), pct(tot - tc, tot), 100], note: "Net of discounts, returns and voids. Cost is the average cost on the item when it was sold." };
  }
  if (tab === "items") {
    const key = document.getElementById("repSort").value, g = [...group(facts, (f) => f.sku)].filter(([, x]) => Math.abs(x.qty) > 0.0005 || Math.abs(x.ex) > 0.004).map(([k, x]) => ({ ...x, profit: x.ex - x.cost }));
    g.sort((a, b) => (key === "units" ? b.qty - a.qty : key === "profit" ? b.profit - a.profit : b.ex - a.ex));
    return { title: "Top items", head: ["SKU", "Item", "Department", "Units", "Net sales ex VAT", "Profit", "Margin %"], types: "tttnmmp",
      rows: g.map((x) => [x.sku, x.name, x.cat, r3(x.qty), r2(x.ex), r2(x.profit), pct(x.profit, x.ex)]), foot: null, note: "Net of returns and voids." };
  }
  if (tab === "profit") {
    const ex = facts.reduce((a, f) => a + f.ex, 0), cost = facts.reduce((a, f) => a + f.cost, 0);
    const disc = r2(state.sales.filter((sl) => { const d = dayStr(sl.at); return d >= from && d <= to; }).reduce((a, sl) => a + sl.discount, 0));
    const g = [...group(facts, (f) => f.sku)].map(([k, x]) => ({ ...x, profit: x.ex - x.cost })).filter((x) => x.ex > 0 && pct(x.profit, x.ex) < 10).sort((a, b) => a.profit - b.profit);
    const nocost = new Set(facts.filter((f) => f.sign > 0 && f.noCost).map((f) => f.sku)).size;
    return { title: "Profit", head: ["SKU", "Item", "Units", "Net sales ex VAT", "Profit", "Margin %"], types: "ttnmmp",
      cards: [["Net sales ex VAT", fm(r2(ex))], ["Cost of goods sold", fm(r2(cost))], ["Gross profit", fm(r2(ex - cost))], ["Margin", pct(ex - cost, ex) + "%"], ["Discounts given", fm(disc)], ["Sold with no cost on file", nocost + " items"]],
      rows: g.map((x) => [x.sku, x.name, r3(x.qty), r2(x.ex), r2(x.profit), pct(x.profit, x.ex)]), foot: null,
      note: "Items below with a margin under 10% or sold at a loss. Items with no cost on file show a margin that is too high, so fix their cost in Inventory." };
  }
  if (tab === "vat") {
    const m = new Map();
    facts.forEach((f) => { const k = f.at ? dayStr(f.at).slice(0, 7) : "", a = m.get(k) || { taxable: 0, exempt: 0, vatSales: 0, vatRef: 0 }; if (f.exempt) a.exempt += f.ex; else a.taxable += f.ex; if (f.sign > 0) a.vatSales += f.vat; else a.vatRef += f.vat; m.set(k, a); });
    const inv = new Map();
    state.sales.forEach((sl) => { const d = dayStr(sl.at); if (d >= from && d <= to) inv.set(d.slice(0, 7), (inv.get(d.slice(0, 7)) || 0) + 1); });
    [...inv.keys()].forEach((k) => { if (!m.has(k)) m.set(k, { taxable: 0, exempt: 0, vatSales: 0, vatRef: 0 }); });
    const rows = [...m].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, a]) => [k, inv.get(k) || 0, r2(a.taxable), r2(a.exempt), r2(a.vatSales), r2(a.vatRef), r2(a.vatSales + a.vatRef)]);
    const foot = ["Total", rows.reduce((t, r) => t + r[1], 0), ...[2, 3, 4, 5, 6].map((i) => r2(rows.reduce((t, r) => t + r[i], 0)))];
    return { title: "VAT summary", head: ["Month", "Tax invoices", "Taxable sales ex VAT", "VAT-exempt sales", "VAT on sales", "VAT refunded", "Net VAT collected"], types: "tnmmmmm", rows, foot,
      note: "Output VAT only. VAT you paid on purchases is not tracked here, so your accountant nets it. Discounts reduce the VAT on the sale. Layaways count on the day completed. Confirm this treatment with your accountant." };
  }
  const prods = state.products.filter((p) => !p.noTrack), d = new Map();
  prods.forEach((p) => { const a = d.get(p.category) || [0, 0, 0, 0]; a[0] += 1; a[1] += p.stock; a[2] += p.stock * (p.cost || 0); a[3] += p.stock * p.price; d.set(p.category, a); });
  const rows = [...d].sort((a, b) => b[1][2] - a[1][2]).map(([k, a]) => [k, a[0], r3(a[1]), r2(a[2]), r2(a[3]), r2(a[3] - a[2])]);
  const foot = ["Total", rows.reduce((t, r) => t + r[1], 0), r3(rows.reduce((t, r) => t + r[2], 0)), ...[3, 4, 5].map((i) => r2(rows.reduce((t, r) => t + r[i], 0)))];
  return { title: "Stock value (as of now)", head: ["Department", "Tracked items", "Units", "Value at cost", "Value at selling price ex VAT", "Potential margin"], types: "tnnmmm", rows, foot,
    cards: [["Items not tracked", String(state.products.filter((p) => p.noTrack).length)], ["Value at cost", fm(foot[3])], ["Value at selling price", fm(foot[4])]],
    note: "Only tracked items are counted. Items not tracked yet are not valued, so count them in Stock to include them." };
}
function renderRep() {
  const from = document.getElementById("repFrom").value, to = document.getElementById("repTo").value;
  if (repTab !== "stockval" && (!from || !to || from > to)) { document.getElementById("repOut").innerHTML = "<p class=\"hint\">Pick a valid date range.</p>"; return; }
  const rep = buildRep(repTab, from, to);
  rep.from = from; rep.to = to; lastRep = rep;
  const cellHtml = (v, t) => (t === "t" ? esc(v) : t === "n" ? esc(v) : t === "p" ? esc(v) + "%" : fm(v));
  const row = (r, cls) => `<tr class="${cls || ""}">${r.map((v, i) => `<td class="${rep.types[i] === "t" ? "" : "num"}">${cellHtml(v, rep.types[i])}</td>`).join("")}</tr>`;
  document.getElementById("repOut").innerHTML = `<h3>${esc(rep.title)}${repTab === "stockval" ? "" : ` <small>${esc(from)} to ${esc(to)}</small>`}</h3>
    ${rep.cards ? `<div class="report-grid">${rep.cards.map(([a, b]) => `<div><span>${esc(a)}</span><strong>${esc(b)}</strong></div>`).join("")}</div>` : ""}
    <div class="table-wrap"><table class="data-table"><thead><tr>${rep.head.map((x, i) => `<th class="${rep.types[i] === "t" ? "" : "num"}">${esc(x)}</th>`).join("")}</tr></thead>
    <tbody>${rep.rows.slice(0, 300).map((r) => row(r)).join("") || `<tr><td colspan="${rep.head.length}" class="more-note">Nothing in this range.</td></tr>`}${rep.foot ? row(rep.foot, "total-row") : ""}</tbody></table></div>
    ${rep.rows.length > 300 ? `<p class="hint">Showing 300 of ${rep.rows.length}. The CSV has all of them.</p>` : ""}
    <p class="hint">${esc(rep.note)}</p>`;
}
function repCsv() {
  if (!lastRep) return;
  const rows = [lastRep.head, ...lastRep.rows, ...(lastRep.foot ? [lastRep.foot] : [])];
  download(`report-${repTab}-${lastRep.from || "now"}-${lastRep.to || ""}.csv`, rows.map((r) => r.map(csvCell).join(",")).join("\n"), "text/csv");
  audit("report exported", `${repTab} ${lastRep.from || ""} ${lastRep.to || ""}`);
}
function repPrint() {
  if (!lastRep) return;
  const r = lastRep, fmtc = (v, t) => (t === "t" || t === "n" ? esc(v) : t === "p" ? esc(v) + "%" : fm(v));
  const tr = (row, th) => `<tr>${row.map((v, i) => `<${th ? "th" : "td"} class="${r.types[i] === "t" ? "" : "num"}">${th ? esc(v) : fmtc(v, r.types[i])}</${th ? "th" : "td"}>`).join("")}</tr>`;
  els.printRoot.innerHTML = `<article class="quote-doc"><div class="q-head"><div><strong class="q-store">${esc(state.settings.storeName)}</strong><div>${esc(r.title)}</div>${r.from ? `<div>${esc(r.from)} to ${esc(r.to)}</div>` : ""}</div><div class="q-title"><div>Printed ${esc(new Date().toLocaleDateString("en-BS"))}</div></div></div>
    ${r.cards ? `<div>${r.cards.map(([a, b]) => `<strong>${esc(a)}:</strong> ${esc(b)} &nbsp; `).join("")}</div>` : ""}
    <table><thead>${tr(r.head, true)}</thead><tbody>${r.rows.map((x) => tr(x)).join("")}${r.foot ? tr(r.foot) : ""}</tbody></table><div class="q-terms">${esc(r.note)}</div></article>`;
  document.getElementById("pageStyle").textContent = "@page{size:letter landscape;margin:.5in}";
  document.documentElement.classList.add("sheet-print");
  window.print();
}
document.getElementById("repTabs").addEventListener("click", (e) => { const b = e.target.closest("[data-rtab]"); if (b) { repTab = b.dataset.rtab; renderReportsView(); } });
document.getElementById("repPreset").onchange = (e) => { if (e.target.value !== "custom") { [document.getElementById("repFrom").value, document.getElementById("repTo").value] = presetRange(e.target.value); } renderRep(); };
["repFrom", "repTo"].forEach((id) => { document.getElementById(id).onchange = () => { document.getElementById("repPreset").value = "custom"; renderRep(); }; });
["repGroup", "repSort"].forEach((id) => { document.getElementById(id).onchange = renderRep; });
document.getElementById("repCsv").onclick = repCsv;
document.getElementById("repPrint").onclick = repPrint;
// ?register=REG-02 in the address gives this computer its own Register ID, and it is remembered.
// Every computer starts as REG-01, and two tills must never share a Register ID (they would share
// one cash drawer and one set of numbers), so the installer puts this in each till's shortcut.
(function applyRegisterFromAddress() {
  const m = /[?&]register=([A-Za-z0-9-]{1,12})(?:&|$)/.exec(window.location.search);
  if (m && state.settings.registerId !== m[1]) { state.settings.registerId = m[1]; saveState(); }
})();

if (USE_SERVER) { applyRole(); initServerMode(); } else autoSignIn();

// ---------- Connected to the shop server ----------
// Items and customers are read from, and saved to, the shop server (js/api.js).
// Sales, stock counts, receiving and returns still stay on this screen until Stage 3.
window.POSContext = () => ({ actor: session ? session.name : "", register: state.settings.registerId });

function serverBulkBlocked() {
  if (!USE_SERVER) return false;
  alert("This bulk change is not available when the till is connected to the shop server.\n\nPut items and customers on the server from the main PC with:\n  node server/import.js backup.json\nthen reload this page.");
  return true;
}

// The yellow bar is only for things that need attention (connecting, sign-in needed, server unreachable).
// When everything is fine nothing is shown, so it never covers the Charge button. There is deliberately no
// "switch to this computer's own data" link here: on a live till that would quietly keep sales off the shop server.
// A manager can still switch with ?useServer=0 in the address (see the README).
function showServerBanner(text, bad) {
  let banner = document.getElementById("serverBanner");
  if (!banner) {
    banner = document.createElement("div");
    banner.id = "serverBanner";
    banner.setAttribute("style", "position:fixed;left:0;right:0;bottom:0;z-index:9999;padding:6px 12px;font:13px system-ui,sans-serif;color:#533;border-top:1px solid #e0c36a");
    document.body.appendChild(banner);
  }
  banner.style.background = bad ? "#fde2e2" : "#fff4d6";
  banner.textContent = text;
  updateOutboxBanner();
}

function hideServerBanner() {
  const banner = document.getElementById("serverBanner");
  if (banner) banner.remove();
  updateOutboxBanner();
}

async function refreshCatalog() {
  const [products, customers] = await Promise.all([window.POSApi.getProducts(), window.POSApi.getCustomers()]);
  state.products = products;
  state.customers = customers;
  window.POSApi.getPriceLevels().then((l) => { state.priceLevels = l; }).catch(() => {});
  serverCatalogLoaded = true;
  if (!state.customers.some((c) => c.id === cart.customerId)) cart.customerId = "c1";
  renderCategories(); renderProducts(); renderCart(); renderInventory(); renderCustomers();
  hideServerBanner(); // connected and loaded: nothing to report
}

async function loadServerStaff() {
  const list = await window.POSApi.getStaff();
  // ids are kept as text so they work with the existing staff screens
  state.users = list.map((p) => ({ id: String(p.id), name: p.name, role: p.role }));
}

async function loadServerSettings() {
  serverSettings = (await window.POSApi.getSettings()).settings;
  cacheTaxSettings(serverSettings);
  state.layawayPolicy = { depositPct: serverSettings.layawayDepositPct, termDays: serverSettings.layawayTermDays, cancelFeePct: serverSettings.layawayCancelFeePct };
  renderSettingsForm();
}

// Runs when this register opens in server mode: find out whether sign-in is required,
// sign in (or ask for a PIN), then load the shared lists.
async function initServerMode() {
  showServerBanner("Connecting to the shop server...");
  try {
    const status = await window.POSApi.getAuthStatus();
    serverRequireSignIn = Boolean(status.requireSignIn);
    await loadServerStaff();
    await loadServerSettings();
    document.getElementById("logoutBtn").classList.toggle("hidden", !serverRequireSignIn);
    if (serverRequireSignIn) {
      if (status.me) {
        session = { id: String(status.me.id), name: status.me.name, role: status.me.role };
        applyRole();
      } else {
        window.POSApi.clearToken();
        showServerBanner("Staff sign-in is required. Please sign in.");
        serverShowLogin();
        return;
      }
    } else {
      // Sign-in is off: act as the first manager on the server (or the local default one).
      session = state.users.find((x) => x.role === "manager") || { id: "open", name: "Manager", role: "manager" };
      applyRole();
    }
    await refreshCatalog();
    await refreshSales();
    await refreshShifts();
    await refreshStock().catch(() => {});
    updateOutboxBanner();
    refreshServerBackup();
    outboxTick();
    if (!window.__outboxTimer) window.__outboxTimer = setInterval(outboxTick, 15000);
  } catch (err) {
    const why = err && err.message ? String(err.message) : String(err);
    showServerBanner((/cannot reach/i.test(why) ? why : "Cannot reach the shop server (" + why + ").") + " Trying again every few seconds.", true);
    // The server may still be starting after a restart: keep asking until it answers, then load everything.
    clearTimeout(window.__serverRetry);
    window.__serverRetry = setTimeout(initServerMode, 5000);
  }
}

function serverShowLogin() {
  showLogin();
  const forgot = document.getElementById("forgotBtn");
  if (forgot) forgot.classList.add("hidden"); // PIN resets are done by a manager, or on the main PC
}

async function serverLogin() {
  const pinBox = document.getElementById("loginPin");
  const staffId = Number(document.getElementById("loginUser").value);
  try {
    const who = await window.POSApi.login(staffId, pinBox.value);
    session = { id: String(who.id), name: who.name, role: who.role };
    pinBox.value = "";
    document.getElementById("login").classList.add("hidden");
    applyRole();
    document.getElementById("logoutBtn").classList.remove("hidden");
    await loadServerStaff();
    await loadServerSettings();
    await refreshCatalog();
    await refreshSales();
  } catch (err) {
    pinBox.value = "";
    alert(err && err.message ? err.message : "Could not sign in.");
  }
}

async function serverLogout() {
  await window.POSApi.logout();
  cart.items = []; renderCart();
  serverShowLogin();
}
document.getElementById("logoutBtn").onclick = serverLogout;

// The server said the sign-in ended (idle too long, or the server restarted).
let signInPromptOpen = false;
window.POSOnUnauthorized = () => {
  if (!USE_SERVER || signInPromptOpen) return;
  signInPromptOpen = true;
  window.POSApi.clearToken();
  closeModal();
  showServerBanner("Your sign-in ended. Please sign in again.", true);
  serverShowLogin();
  setTimeout(() => { signInPromptOpen = false; }, 1000);
};

async function serverSaveStaff(existing, name, role, pin) {
  try {
    const changes = { name, role };
    if (pin) changes.pin = pin;
    if (existing) await window.POSApi.updateStaff(existing.id, changes);
    else await window.POSApi.createStaff({ name, role, pin });
    await loadServerStaff();
    if (existing && session && session.id === existing.id) { session = { ...session, name, role }; applyRole(); }
    closeModal(); renderUsers();
  } catch (err) {
    alert(`Not saved: ${err && err.message ? err.message : err}`);
  }
}

async function serverRemoveStaff(person) {
  if (!confirm(`Remove ${person.name}? They are switched off, not erased, so old sales and the log still show their name.`)) return;
  try {
    await window.POSApi.removeStaff(person.id);
    await loadServerStaff();
    closeModal(); renderUsers();
  } catch (err) {
    alert(`Not removed: ${err && err.message ? err.message : err}`);
  }
}

// ---------- Checkout in server mode ----------
// Money features still being moved to the server. They are switched off in server mode,
// so nothing can change stock or takings on this screen only.

async function refreshSales() {
  const [sales, layaways] = await Promise.all([window.POSApi.getSales(), window.POSApi.getLayaways()]);
  state.sales = sales;
  state.layaways = layaways;
  // Payments customers made on their accounts (money in) and store credit paid out, for the end-of-day screen.
  try { state.acctMoves = await window.POSApi.getAccountMoves(new Date(Date.now() - 60 * 86400000).toLocaleDateString("en-CA")); } catch { state.acctMoves = state.acctMoves || []; }
  if (document.getElementById("view-sales").classList.contains("active")) renderSales();
  if (document.getElementById("view-layaway").classList.contains("active")) renderLayaway();
}

// ---------- Cash drawer in server mode ----------
// The server owns the drawer: it works out the expected cash from the database, allows only one open
// drawer per register, and keeps every count. The till only shows what the server says.
async function refreshShifts() {
  const list = await window.POSApi.getShifts();
  state.shifts = list.slice().reverse(); // oldest first, as the screens expect
  updateDrawerNote();
}

function applyServerShift(sh) {
  const i = state.shifts.findIndex((x) => x.id === sh.id);
  const mine = sh.mine !== undefined ? sh.mine : (i >= 0 ? state.shifts[i].mine : true);
  const next = { ...sh, mine };
  if (i >= 0) state.shifts[i] = next; else state.shifts.push(next);
}

let pendingDrawer = null; // lets a retry after a dropped connection be recognised as the same request
function drawerRef(sig) {
  if (!pendingDrawer || pendingDrawer.sig !== sig) pendingDrawer = { ref: newClientRef(), sig };
  return pendingDrawer.ref;
}

function drawerFailed(err, what) {
  alert(`${what} did not save: ${err && err.message ? err.message : err}`);
  refreshShifts().then(renderDrawer).catch(() => {});
}

async function serverOpenDrawer(float) {
  try {
    const r = await window.POSApi.shiftAction(null, "open", { float, clientRef: drawerRef("open:" + float) });
    pendingDrawer = null;
    applyServerShift({ ...r.shift, mine: true });
    renderDrawer();
  } catch (err) { drawerFailed(err, "Opening the drawer"); }
}

async function serverDrawerMove(kind, amount, reason) {
  const sh = currentShift();
  if (!sh) return alert("The drawer is not open.");
  try {
    const r = await window.POSApi.shiftAction(sh.id, "move", { kind, amount, reason, clientRef: drawerRef(["move", sh.id, kind, amount, reason].join("|")) });
    pendingDrawer = null;
    applyServerShift(r.shift);
    closeModal(); renderDrawer();
  } catch (err) { drawerFailed(err, kind === "out" ? "The paid out" : "The paid in"); }
}

async function serverNoSale(reason) {
  const sh = currentShift();
  if (!sh) return;
  try {
    const r = await window.POSApi.shiftAction(sh.id, "no-sale", { reason });
    applyServerShift(r.shift);
    renderDrawer();
  } catch (err) { drawerFailed(err, "The no-sale note"); }
}

async function serverCloseDrawer(sh, counted, note) {
  try {
    const r = await window.POSApi.shiftAction(sh.id, "close", { counted, note });
    applyServerShift(r.shift);
    closeModal(); renderDrawer();
    printShift(state.shifts.find((x) => x.id === r.shift.id));
  } catch (err) {
    // the server's own figure may differ from the screen's if another sale arrived meanwhile
    drawerFailed(err, "Closing the drawer");
  }
}

// ---------- Stock control in server mode ----------
// Quantities are changed by the server as a difference inside one transaction, so a sale at another
// register while someone counts, receives or adjusts is never lost. The till only shows what it is told.
async function refreshStock() {
  if (!USE_SERVER) return;
  const [counts, receipts] = await Promise.all([window.POSApi.getCounts(), window.POSApi.getReceipts()]);
  state.counts = counts;
  state.receipts = receipts;
}

function patchProducts(list) {
  (list || []).forEach((u) => {
    const p = state.products.find((x) => x.sku === u.sku);
    if (p) { p.stock = u.stock; p.cost = u.cost; p.noTrack = u.noTrack; p.version = u.version; }
  });
  renderInventory(); renderProducts();
}

function stockFailed(err, what) {
  alert(`${what} did not save: ${err && err.message ? err.message : err}`);
  refreshStock().then(() => { renderStock(); }).catch(() => {});
}

async function serverAdjust(p, delta) {
  try {
    const r = await window.POSApi.stockAdjust({ sku: p.sku, delta, clientRef: newClientRef() });
    patchProducts([r.product]);
  } catch (err) { stockFailed(err, "The stock change"); }
}

async function serverStartCount(name, scope, blind) {
  try {
    const r = await window.POSApi.startCount({ name, scope, blind, clientRef: newClientRef() });
    await refreshStock();
    cntReview = false; cntCurrent = null;
    renderStock();
    void r;
  } catch (err) { stockFailed(err, "Starting the count"); }
}

async function serverCountLine(sess, sku, counted, mode) {
  try {
    const r = await window.POSApi.countAction(sess.id, "lines", { sku, counted, mode });
    sess.lines[sku] = r.line;
    cntCurrent = null; cntChoices = [];
    renderCountTab();
  } catch (err) { stockFailed(err, "That count"); }
}

async function serverDiscardCount(sess) {
  try {
    await window.POSApi.countAction(sess.id, "discard");
    await refreshStock();
    cntReview = false;
    renderStock();
  } catch (err) { stockFailed(err, "Discarding the count"); }
}

async function serverApplyCount(sess, zero) {
  try {
    const r = await window.POSApi.countAction(sess.id, "apply", { zero });
    patchProducts(r.updated);
    await refreshStock();
    cntCurrent = null; cntReview = false;
    renderStock();
    const s = r.count.summary || {};
    alert(`Count applied: ${s.changed || 0} items changed, net ${s.units || 0} units.`);
  } catch (err) { stockFailed(err, "Applying the count"); }
}

let pendingDelivery = null; // the same delivery sent again after a dropped connection is recognised, never doubled
async function serverPostDelivery() {
  const lines = rcvDraft.lines.map((l) => ({ sku: l.sku, qty: l.qty, cost: l.cost }));
  const bill = rcvDraft.makeBill ? { vatAmount: rcvDraft.vat || "0", otherCharges: rcvDraft.other || "0", paidDate: rcvDraft.paidNow ? new Date().toLocaleDateString("en-CA") : "", paidMethod: rcvDraft.paidNow ? rcvDraft.paidMethod : "" } : undefined;
  const sig = JSON.stringify([rcvDraft.supplier, rcvDraft.ref, lines, bill]);
  if (!pendingDelivery || pendingDelivery.sig !== sig) pendingDelivery = { ref: newClientRef(), sig };
  try {
    const r = await window.POSApi.receiveDelivery({ supplier: rcvDraft.supplier, ref: rcvDraft.ref, lines, bill, clientRef: pendingDelivery.ref });
    pendingDelivery = null;
    rcvDraft.lines = []; rcvDraft.supplier = ""; rcvDraft.ref = ""; rcvDraft.vat = ""; rcvDraft.other = ""; rcvDraft.paidNow = false;
    patchProducts(r.updated);
    await refreshStock();
    renderReceiveTab();
    if (r.bill) alert(`Delivery posted. Supplier bill ${r.bill.number} entered ($${money(r.bill.totalCents / 100)}${r.bill.paidDate ? ", paid" : ", not paid yet"}). You can see it in Accounting > Bills.`);
  } catch (err) {
    alert(`The delivery did not save: ${err && err.message ? err.message : err}${err && err.status === 0 ? "\n\nIt may or may not have been saved. Press Post again: it will not be counted twice." : ""}`);
  }
}

function newClientRef() {
  const bytes = new Uint8Array(12);
  (window.crypto || window.msCrypto).getRandomValues(bytes);
  return Date.now().toString(36) + "-" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- Selling while the server cannot be reached ----------
function getOutbox() {
  if (!outboxObj && window.POSOutbox) outboxObj = window.POSOutbox.createOutbox({ api: window.POSApi, storage: window.localStorage });
  return outboxObj;
}

// Returns the finished sale if it was kept for later, false if this till refused to (the cashier has been told),
// or null if offline selling does not apply (then the normal "press again" message is shown).
function queueOfflineSale(body, tender, tendered, cardAmount, t, bin) {
  const ob = getOutbox();
  if (!ob || body.quoteNo) return null;
  const register = state.settings.registerId;
  const no = ob.take(register);
  if (!no) {
    alert("The shop server cannot be reached and this till has no spare receipt numbers left, so it cannot sell offline.\n\nWait for the connection to come back, then try again.");
    return false;
  }
  const at = new Date().toISOString();
  const total = t.total;
  let payments;
  if (tender === "Cash") payments = [{ method: "Cash", amount: total, tendered: r2(tendered), change: r2(tendered - total) }];
  else if (tender === "Card") payments = [{ method: "Card", amount: total }];
  else {
    const cash = r2(total - cardAmount);
    payments = [{ method: "Card", amount: r2(cardAmount) }, { method: "Cash", amount: cash, tendered: r2(tendered), change: r2(tendered - cash) }];
  }
  const sale = {
    receiptNo: no, at, cashier: session.name, customerName: currentCustomer().name, heldName: cart.holdName || "", customerId: cart.customerId, bin,
    items: cart.items.map((i) => ({ ...i })), subtotal: t.subtotal, vat: t.vat, discount: t.discount, total, tender, payments,
    tendered: r2(payments.reduce((a, p) => a + (p.tendered != null ? p.tendered : p.amount), 0)),
    change: r2(payments.reduce((a, p) => a + (p.change || 0), 0)),
    store: { ...state.settings }, register, offline: true, voided: false
  };
  const kept = ob.add({ total, body: { ...body, offline: { receiptNo: no, at } } }); // keeps the same clientRef: if the first try did reach the server, it is recognised
  if (!kept) {
    alert("This computer could not store the sale for later (its storage may be full), so nothing was sold. Free some space or wait for the connection.");
    return false;
  }
  cart.items.forEach((line) => {
    const p = state.products.find((x) => x.sku === line.sku);
    if (p && !p.noTrack) p.stock = r3(Math.max(0, p.stock - line.qty));
  });
  updateOutboxBanner();
  return sale;
}

function updateOutboxBanner() {
  const ob = getOutbox();
  let el = document.getElementById("outboxBanner");
  const c = ob ? ob.counts() : { waiting: 0, stuck: 0 };
  if (!c.waiting && !c.stuck) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement("div");
    el.id = "outboxBanner";
    el.setAttribute("style", "position:fixed;left:0;right:0;bottom:30px;z-index:9999;padding:6px 12px;font:13px system-ui,sans-serif;border-top:1px solid #c88");
    document.body.appendChild(el);
  }
  el.style.bottom = document.getElementById("serverBanner") ? "30px" : "0";
  el.style.background = c.stuck ? "#fde2e2" : "#fff0c2";
  el.style.color = "#422";
  el.textContent = "";
  const parts = [];
  if (c.waiting) parts.push(`${c.waiting} sale${c.waiting === 1 ? "" : "s"} saved on this till, waiting to be sent to the shop server. Keep this page open.`);
  if (c.stuck) parts.push(`${c.stuck} sale${c.stuck === 1 ? "" : "s"} could not be saved by the server. Tell a manager.`);
  el.append(parts.join(" ") + " ");
  if (c.stuck) {
    const a = document.createElement("a");
    a.href = "#"; a.textContent = "Show details";
    a.onclick = (e) => { e.preventDefault(); alert(ob.stuck().map((x) => `${x.receiptNo} ($${money(x.total)}): ${x.error}`).join("\n")); };
    el.appendChild(a);
  }
}

let outboxBusy = false;
async function outboxTick() {
  const ob = getOutbox();
  if (!ob || !USE_SERVER || outboxBusy) return;
  outboxBusy = true;
  try {
    if (ob.counts().waiting) {
      const r = await ob.flush();
      (r.renumbered || []).forEach((x) => alert(`Receipt ${x.queued} was printed while the till was offline, but the server had already saved that same sale as ${x.saved}. Keep ${x.saved} and tell a manager.`));
      if (r.sent.length) { await refreshCatalog().catch(() => {}); await refreshSales().catch(() => {}); await refreshShifts().catch(() => {}); }
    }
    if (!ob.counts().waiting) await ob.topUp(state.settings.registerId).catch(() => {});
  } catch (e) { /* try again on the next tick */ }
  outboxBusy = false;
  updateOutboxBanner();
}
window.addEventListener("online", outboxTick);
window.addEventListener("beforeunload", (e) => {
  const ob = getOutbox();
  if (USE_SERVER && ob && ob.counts().waiting) { e.preventDefault(); e.returnValue = "Some sales have not been sent to the shop server yet."; }
});

let saleInFlight = false;
let pendingSale = null; // { ref, sig }: lets a retry after a dropped connection be recognised as the same sale

async function serverCompleteSale(tender, tendered, cardAmount, t, bin) {
  if (saleInFlight) return;
  const body = {
    items: cart.items.map((i) => ({ ...i })),
    discount: cart.discount,
    tender, tendered, cardAmount,
    reference: (tender === "Cheque" || tender === "Transfer") ? payReference() : undefined,
    customerId: cart.customerId,
    customerName: currentCustomer().name,
    bin,
    heldName: cart.holdName || "",
    quoteNo: cart.quoteNo || undefined,
    clientTotal: t.total,
    exchange: cart.exchange ? { receiptNo: cart.exchange.receiptNo, lines: cart.exchange.picks.map((p) => ({ sku: p.sku, qty: p.qty })), extras: cart.exchange.extras.map((x) => ({ sku: x.sku, qty: x.qty, price: x.price })), reason: "" } : undefined,
    store: { ...state.settings }
  };
  const sig = JSON.stringify(body);
  // The same reference is reused if this exact sale is sent again, so it can never be saved twice.
  if (!pendingSale || pendingSale.sig !== sig) pendingSale = { ref: newClientRef(), sig };
  body.clientRef = pendingSale.ref;
  saleInFlight = true;
  let sale;
  try {
    sale = await window.POSApi.createSale(body);
  } catch (err) {
    saleInFlight = false;
    const d = (err && err.data) || {};
    if (d.sku && d.onHand !== undefined) {
      const p = state.products.find((x) => x.sku === d.sku);
      if (p) { p.stock = d.onHand; renderProducts(); }
    }
    if (err && err.status === 0 && cart.exchange) {
      alert(`${err.message}\n\nAn exchange can only be taken while this till is connected to the shop server.\n\nIt may or may not have been saved. Press the payment button again: if it was saved, you will get the same receipt, not a second sale.`);
      return;
    }
    if (err && err.status === 0 && ["Account", "Cheque", "Transfer"].includes(tender)) {
      alert(`${err.message}\n\nAccount, cheque and transfer sales can only be taken while this till is connected to the shop server.\n\nThe sale may or may not have been saved. Press the payment button again: if it was saved, you will get the same receipt, not a second sale.`);
      return;
    }
    if (err && err.status === 0) {
      // No connection: if this is a plain sale and the register holds spare receipt numbers, sell now and send later.
      const queued = queueOfflineSale(body, tender, tendered, cardAmount, t, bin);
      if (queued) { pendingSale = null; afterServerSale(queued, bin); return; }
      if (queued === null) {
        alert(`${err.message}\n\nThe sale may or may not have been saved. Press the payment button again: if it was saved, you will get the same receipt, not a second sale.`);
      }
    } else {
      alert(`Not charged: ${err && err.message ? err.message : err}`);
    }
    return;
  }
  saleInFlight = false;
  pendingSale = null;
  afterServerSale(sale, bin);
  outboxTick();
}

// Everything that happens on screen once a sale is done, whether the server took it now or the till is holding it.
function afterServerSale(sale, bin) {
  // Bring this screen up to date with what the server did.
  (sale.updated || []).forEach((u) => {
    const p = state.products.find((x) => x.sku === u.sku);
    if (p) { p.stock = u.stock; p.version = u.version; }
  });
  delete sale.stock; delete sale.updated;
  if (sale.exchange) { applyServerSale(sale.exchange.sale, []); delete sale.exchange; } // the sale the items came back from now shows its return
  state.sales.push(sale);
  if (sale.quoteNo) {
    const q = state.quotes.find((x) => x.no === sale.quoteNo);
    if (q) { q.status = "converted"; q.receiptNo = sale.receiptNo; }
  }
  if (bin) {
    const cust = currentCustomer();
    if (cust) cust.bin = bin;
  }
  const chk = document.getElementById("printReceiptChk");
  const wantPrint = chk ? chk.checked : true;
  if (state.settings.drawerOnCash && sale.payments.some((p) => p.method === "Cash") && (state.settings.drawerType !== "driver" || !wantPrint)) openDrawer(false);
  resetCart();
  closeModal();
  renderCart();
  renderProducts();
  if (wantPrint) printSale(sale);
  else showSaleDone(sale);
}

// Returns and voids go to the server, which restores stock, works out the refund and
// sends back the updated sale.
function applyServerSale(updatedSale, updatedStock) {
  const i = state.sales.findIndex((x) => x.receiptNo === updatedSale.receiptNo);
  if (i >= 0) state.sales[i] = updatedSale; else state.sales.push(updatedSale);
  (updatedStock || []).forEach((u) => {
    const p = state.products.find((x) => x.sku === u.sku);
    if (p) { p.stock = u.stock; p.version = u.version; }
  });
}

async function serverVoid(sale, reason) {
  try {
    const r = await window.POSApi.voidSale(sale.receiptNo, reason.trim());
    applyServerSale(r.sale, r.updated);
    renderSales(); renderProducts();
  } catch (err) {
    alert(`Not voided: ${err && err.message ? err.message : err}`);
    refreshSales().catch(() => {});
  }
}

let pendingReturn = null; // lets a retry after a dropped connection be recognised as the same return

async function serverReturn(sale, picks, reason, refundTo, extras = []) {
  const lines = picks.map((p) => ({ sku: p.line.sku, qty: p.qty }));
  const xs = extras.map((x) => ({ sku: x.sku, qty: x.qty, price: x.price }));
  const sig = JSON.stringify([sale.receiptNo, lines, xs, reason, refundTo || ""]);
  if (!pendingReturn || pendingReturn.sig !== sig) pendingReturn = { ref: newClientRef(), sig };
  try {
    const r = await window.POSApi.returnItems(sale.receiptNo, lines, reason, pendingReturn.ref, refundTo, xs);
    pendingReturn = null;
    if (sale.customerId && sale.customerId !== "c1") refreshCatalog().catch(() => {}); // the customer's balance changed
    applyServerSale(r.sale, r.updated);
    closeModal(); renderSales(); renderProducts();
    els.printRoot.innerHTML = refundReceiptHTML(r.sale, r.return);
    window.print();
  } catch (err) {
    if (err && err.status === 0) {
      alert(`${err.message}\n\nThe refund may or may not have been saved. Press Refund again: if it was saved, you will get the same refund, not a second one.`);
    } else {
      alert(`Not refunded: ${err && err.message ? err.message : err}`);
      refreshSales().catch(() => {});
    }
  }
}

// ---------- Layaway in server mode ----------
function applyServerLayaway(l, updatedStock) {
  const i = state.layaways.findIndex((x) => x.no === l.no);
  if (i >= 0) state.layaways[i] = l; else state.layaways.push(l);
  (updatedStock || []).forEach((u) => {
    const p = state.products.find((x) => x.sku === u.sku);
    if (p) { p.stock = u.stock; p.version = u.version; }
  });
}

let pendingLayaway = null; // { ref, sig }: a retry after a dropped connection is recognised as the same request
function layawayRef(sig) {
  if (!pendingLayaway || pendingLayaway.sig !== sig) pendingLayaway = { ref: newClientRef(), sig };
  return pendingLayaway.ref;
}

function layawayFailed(err, what) {
  const d = (err && err.data) || {};
  if (d.sku && d.onHand !== undefined) {
    const p = state.products.find((x) => x.sku === d.sku);
    if (p) { p.stock = d.onHand; renderProducts(); }
  }
  if (err && err.status === 0) {
    alert(`${err.message}\n\nThe ${what} may or may not have been saved. Do it again: if it was saved, you will get the same one back, not a second.`);
  } else {
    alert(`Not saved: ${err && err.message ? err.message : err}`);
  }
}

async function serverCreateLayaway(t, fd, dep, method) {
  const body = {
    items: cart.items.map((i) => ({ ...i })),
    discount: cart.discount,
    customerId: cart.customerId,
    who: String(fd.get("who")).trim(),
    phone: String(fd.get("phone")).trim(),
    days: Math.floor(Number(fd.get("days")) || 0) || undefined,
    notes: String(fd.get("notes")).trim(),
    deposit: dep,
    method,
    cashIn: method === "Cash" ? r2(fd.get("cashIn") || dep) : undefined,
    clientTotal: t.total,
    store: { storeName: state.settings.storeName, addr1: state.settings.addr1, phone: state.settings.phone, vatNo: state.settings.vatNo }
  };
  body.clientRef = layawayRef(JSON.stringify(body));
  try {
    const r = await window.POSApi.createLayaway(body);
    pendingLayaway = null;
    applyServerLayaway(r.layaway, r.updated);
    resetCart(); closeModal(); renderCart(); renderProducts();
    printLayaway(r.layaway, 0);
  } catch (err) {
    layawayFailed(err, "layaway");
  }
}

async function serverLayawayPayment(l, amount, method, cashIn) {
  const body = { amount, method, cashIn };
  body.clientRef = layawayRef(JSON.stringify([l.no, body]));
  try {
    const r = await window.POSApi.layawayAction(l.no, "payment", body);
    pendingLayaway = null;
    applyServerLayaway(r.layaway);
    closeModal(); renderLayaway();
    const now = state.layaways.find((x) => x.no === l.no);
    if (layBal(now) <= 0.004) completeLayaway(now); else printLayaway(now, now.payments.length - 1);
  } catch (err) {
    layawayFailed(err, "payment");
    refreshSales().catch(() => {});
  }
}

async function serverCompleteLayaway(l) {
  try {
    const r = await window.POSApi.layawayAction(l.no, "complete", { store: { ...state.settings } });
    applyServerLayaway(r.layaway);
    if (!state.sales.some((x) => x.receiptNo === r.sale.receiptNo)) state.sales.push(r.sale);
    renderLayaway();
    printSale(r.sale);
  } catch (err) {
    alert(`Not completed: ${err && err.message ? err.message : err}`);
    refreshSales().catch(() => {});
  }
}

async function serverCancelLayaway(l, fee, reason) {
  try {
    const r = await window.POSApi.layawayAction(l.no, "cancel", { fee, reason });
    applyServerLayaway(r.layaway, r.updated);
    closeModal(); renderLayaway(); renderProducts();
    const c = r.layaway.cancel;
    els.printRoot.innerHTML = `<article class="receipt"><div class="center store">${esc(state.settings.storeName)}</div><div class="center bold">LAYAWAY CANCELLED ${esc(l.no)}</div><div class="center">${esc(l.who)}</div><hr class="dash" />
      <div class="row"><span>Paid</span><span>$${money(layPaid(r.layaway))}</span></div><div class="row"><span>Fee kept</span><span>$${money(c.fee)}</span></div>
      ${c.pay.map((p) => `<div class="row"><span>Refund ${esc(p.method)}</span><span>$${money(p.amount)}</span></div>`).join("")}<div class="tiny">Customer signature: ______________________</div></article>`;
    window.print();
  } catch (err) {
    alert(`Not cancelled: ${err && err.message ? err.message : err}`);
    refreshSales().catch(() => {});
  }
}

async function serverExtendLayaway(l, days) {
  try {
    const r = await window.POSApi.layawayAction(l.no, "extend", { days });
    applyServerLayaway(r.layaway);
    renderLayaway();
  } catch (err) {
    alert(`Not extended: ${err && err.message ? err.message : err}`);
  }
}

// The layaway rules are the shop's, so they are saved on the server for every register.
async function serverSaveLayawayPolicy() {
  try {
    const current = (await window.POSApi.getSettings()).settings;
    const pol = state.layawayPolicy;
    const saved = await window.POSApi.saveSettings({ ...current, layawayDepositPct: pol.depositPct, layawayTermDays: pol.termDays, layawayCancelFeePct: pol.cancelFeePct });
    serverSettings = saved.settings; cacheTaxSettings(serverSettings);
  } catch (err) {
    alert(`Policy not saved to the server: ${err && err.message ? err.message : err}`);
  }
  await loadServerSettings().catch(() => {});
  renderLayaway();
}

// ---------- Held sales and quotes in server mode ----------
async function refreshHolds() {
  state.holds = await window.POSApi.getHolds();
}

async function refreshQuotes() {
  state.quotes = await window.POSApi.getQuotes();
  if (document.getElementById("view-quotes").classList.contains("active")) renderQuotes();
}

async function serverHold(held) {
  try {
    await window.POSApi.createHold(held);
    resetCart();
    renderCart();
  } catch (err) {
    alert(`Not held (the sale is still open): ${err && err.message ? err.message : err}`);
  }
}

async function serverSaveQuote(q) {
  try {
    const saved = await window.POSApi.createQuote(q);
    state.quotes.push(saved);
    resetCart();
    closeModal();
    renderCart();
    printQuote(saved, false);
  } catch (err) {
    alert(`Quote not saved (nothing was printed): ${err && err.message ? err.message : err}`);
  }
}

async function serverQuoteAction(no, action) {
  try {
    await window.POSApi.quoteAction(no, action);
    await refreshQuotes();
  } catch (err) {
    alert(err && err.message ? err.message : "That did not work.");
    refreshQuotes().catch(() => {});
  }
}

async function serverConvertQuote(no, receiptNo) {
  try {
    await window.POSApi.quoteAction(no, "convert", { receiptNo });
  } catch (err) {
    alert(`The sale went through, but ${no} could not be marked as sold on the server: ${err && err.message ? err.message : err}`);
  }
}

// Settings: shop name, address, phone and footer go to the shop server so every register
// prints the same receipt header. Email, VAT number, register ID and the cash drawer
// stay on this register (each register has its own).
async function serverSaveSettings(wantSignIn, wantOversell) {
  try {
    const current = (await window.POSApi.getSettings()).settings;
    const next = {
      ...current,
      shopName: state.settings.storeName,
      address: [state.settings.addr1, state.settings.addr2].filter(Boolean).join("\n"),
      phone: state.settings.phone,
      receiptFooter: state.settings.footer,
      requireSignIn: wantSignIn,
      stockPolicy: wantOversell ? "allow" : "block"
    };
    const saved = await window.POSApi.saveSettings(next);
    serverSettings = saved.settings; cacheTaxSettings(serverSettings);
    if (wantSignIn && !serverRequireSignIn) {
      serverRequireSignIn = true;
      alert("Settings saved. Staff sign-in is now required, so please sign in.");
      window.POSApi.clearToken();
      document.getElementById("logoutBtn").classList.remove("hidden");
      serverShowLogin();
      return;
    }
    if (!wantSignIn && serverRequireSignIn) {
      serverRequireSignIn = false;
      document.getElementById("logoutBtn").classList.add("hidden");
    }
    alert("Settings saved to the shop server.");
  } catch (err) {
    alert(`Not saved to the server: ${err && err.message ? err.message : err}`);
  }
}

// A failed save: say why. If someone else saved first, reload the list so the next try is fresh.
async function serverSaveFailed(err, what) {
  if (window.POSApi.isConflict(err)) {
    alert(`${err.message}\n\nThe list has been refreshed. Open the ${what} again and redo your change.`);
    closeModal();
    try { await refreshCatalog(); } catch (e) { /* banner already explains */ }
  } else {
    alert(`Not saved: ${err && err.message ? err.message : err}`);
  }
}

async function serverSaveProduct(next, existing) {
  const payload = { ...next };
  try {
    const saved = existing
      ? await window.POSApi.updateProduct(existing.sku, payload, existing.version)
      : await window.POSApi.createProduct(payload);
    const i = state.products.findIndex((x) => x.sku === saved.sku);
    if (i >= 0) state.products[i] = saved; else state.products.push(saved);
    closeModal(); renderCategories(); renderProducts(); renderInventory();
  } catch (err) {
    await serverSaveFailed(err, "item");
  }
}

async function serverRemoveProduct(p) {
  if (!confirm(`Remove ${p.name} from the item list?\nIt is switched off, not erased. Past receipts are not affected.`)) return;
  try {
    await window.POSApi.removeProduct(p.sku, p.version);
    state.products = state.products.filter((x) => x.sku !== p.sku);
    closeModal(); renderCategories(); renderProducts(); renderInventory();
  } catch (err) {
    await serverSaveFailed(err, "item");
  }
}

async function serverSaveCustomer(next, existing, assignToSale = false) {
  try {
    const saved = existing
      ? await window.POSApi.updateCustomer(existing.id, next, existing.version)
      : await window.POSApi.createCustomer(next);
    const i = state.customers.findIndex((x) => x.id === saved.id);
    if (i >= 0) state.customers[i] = saved; else state.customers.push(saved);
    closeModal(); renderCustomers();
    if (assignToSale) assignCustomerToSale(saved);
  } catch (err) {
    await serverSaveFailed(err, "customer");
  }
}
