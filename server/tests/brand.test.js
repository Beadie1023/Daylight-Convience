const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");
const { brandInitials } = require("../brand");
const { openDatabase } = require("../db");
const { getSettings, putSettings } = require("../settings");
const { withServer } = require("./helpers");

function call(base, method, p) {
  return fetch(`${base}${p}`, { method }).then(async (r) => ({ status: r.status, body: await r.json() }));
}

const CASES = [
  ["Screws and Tools", "ST"], ["KTAR Building Supplies", "KB"], ["KTAR Hardware", "KH"], ["Island Tools", "IT"],
  ["Hardware", "HA"], ["", "POS"], ["   ", "POS"], ["A & B Supply Ltd", "AB"], ["5 Star Hardware", "5S"],
  ["the Home Depot", "HD"], ["Ünal Yapı", "ÜY"], ["The Co", "TC"], ["K", "K"]
];

test("the shop mark takes the first letters of the first two words and skips little words", () => {
  for (const [name, want] of CASES) assert.equal(brandInitials(name), want, JSON.stringify(name));
});

test("the till's copy of the mark rule (app.js) gives the same answers as the server's", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "..", "app.js"), "utf8");
  const start = src.indexOf("const BRAND_SKIP_WORDS");
  const end = src.indexOf("function brandIconUrl");
  assert.ok(start > 0 && end > start, "could not find the rule in app.js");
  const ctx = vm.createContext({});
  vm.runInContext(src.slice(start, end) + "\nthis.brandInitials = brandInitials;", ctx);
  for (const [name] of CASES) assert.equal(ctx.brandInitials(name), brandInitials(name), JSON.stringify(name));
});

test("GET /api/brand gives the name and mark to anyone, even when sign-in is required", async () => {
  await withServer(async ({ db, base }) => {
    let r = await call(base, "GET", "/api/brand");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { name: "", initials: "POS" });
    putSettings(db, { ...getSettings(db), shopName: "KTAR Hardware", requireSignIn: true });
    r = await call(base, "GET", "/api/brand");
    assert.equal(r.status, 200, "no sign-in needed");
    assert.deepEqual(r.body, { name: "KTAR Hardware", initials: "KH" });
  });
});

test("shop-name.js shows and sets the name and keeps every other setting", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pos-name-"));
  const dbPath = path.join(dir, "pos.db");
  const db = openDatabase(dbPath);
  putSettings(db, { ...getSettings(db), shopName: "Old Name", phone: "242-555-0100", layawayTermDays: 90 });
  db.close();
  const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, "..", "shop-name.js"), ...args], { env: { ...process.env, DB_PATH: dbPath }, encoding: "utf8" });
  let out = run();
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout.trim().split("\n").pop()), { name: "Old Name", initials: "ON" });
  out = run("KTAR", "Hardware");
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout.trim().split("\n").pop()), { name: "KTAR Hardware", initials: "KH" });
  const check = openDatabase(dbPath);
  const s = getSettings(check);
  check.close();
  assert.equal(s.shopName, "KTAR Hardware");
  assert.equal(s.phone, "242-555-0100", "other settings are untouched");
  assert.equal(s.layawayTermDays, 90);
});
