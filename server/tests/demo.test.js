const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tempDbPath } = require("./helpers");
const { openDatabase } = require("../db");
const { loadBackup, importBackup } = require("../import");

const root = path.join(__dirname, "..", "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "demo", "demos.json"), "utf8"));

test("the demo menu lists real files with a title and a description", () => {
  assert.ok(manifest.length >= 4);
  const names = new Set();
  for (const m of manifest) {
    assert.ok(m.title && m.about, `${m.file} needs a title and about text`);
    assert.ok(fs.existsSync(path.join(root, "demo", m.file)), `${m.file} is in the menu but not in the demo folder`);
    assert.ok(!names.has(m.file), `${m.file} is listed twice`);
    names.add(m.file);
  }
});

test("every demo shop in the menu loads into a fresh database with no errors, and its items work", () => {
  for (const m of manifest) {
    const db = openDatabase(tempDbPath());
    const result = importBackup(db, loadBackup(path.join(root, "demo", m.file)));
    assert.equal(result.ok, true, `${m.file}: ${JSON.stringify(result.errors)}`);
    const n = db.prepare("SELECT COUNT(*) c FROM products").get().c;
    assert.ok(n >= 20, `${m.file} has only ${n} items`);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM products WHERE name = ''").get().c, 0, `${m.file} has items without a name`);
    // The original hardware sample has a few zero-priced items; the shops made for the menu must all have prices.
    if (m.file !== "hardware-shop.json") {
      assert.equal(db.prepare("SELECT COUNT(*) c FROM products WHERE price_cents <= 0").get().c, 0, `${m.file} has items without a price`);
    }
    db.close();
  }
});

test("the installer and the switch-demo tool both use the shared demo menu", () => {
  const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
  assert.match(read("deploy/install-store.ps1"), /demo-shops\.ps1/);
  assert.match(read("deploy/install-store.ps1"), /Select-DemoShop/);
  assert.match(read("deploy/load-demo.ps1"), /Select-DemoShop/);
  assert.match(read("LOAD-DEMO.bat"), /load-demo\.ps1/);
  // Windows scripts need Windows line endings to run reliably from a double-click.
  for (const f of ["LOAD-DEMO.bat", "deploy/load-demo.ps1", "deploy/demo-shops.ps1", "deploy/install-store.ps1"]) {
    assert.ok(!/[^\r]\n/.test(read(f)), `${f} must use Windows (CRLF) line endings`);
  }
});

test("the trial SETUP.bat offers every demo shop in the menu", () => {
  const setup = fs.readFileSync(path.join(root, "SETUP.bat"), "utf8");
  for (const m of manifest) assert.ok(setup.includes(m.file), `SETUP.bat does not offer ${m.file}`);
  assert.ok(!/[^\r]\n/.test(setup), "SETUP.bat must use Windows (CRLF) line endings");
});
