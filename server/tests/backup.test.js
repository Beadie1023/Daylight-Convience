const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { withServer, tempDir } = require("./helpers");
const { openDatabase } = require("../db");
const backup = require("../backup");

function call(base, method, p, body, headers = {}) {
  return fetch(`${base}${p}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
}
const R1 = { "X-Register": "R1", "X-Actor": "Ann" };
const today = () => new Date().toLocaleDateString("en-CA");

// A small shop with a bit of everything: items, cash and card sales, a return, a layaway and an open drawer.
async function trade(base) {
  for (const sku of ["A", "B"]) {
    const r = await call(base, "POST", "/api/products", { sku, name: `Item ${sku}`, stock: 50, price: 10, cost: 4, barcode: "", category: "T" });
    assert.equal(r.status, 201);
  }
  await call(base, "POST", "/api/shifts/open", { float: 100 }, R1);
  const s1 = await call(base, "POST", "/api/sales", { tender: "Cash", tendered: 50, items: [{ sku: "A", qty: 2, price: 10 }] }, R1);
  await call(base, "POST", "/api/sales", { tender: "Card", items: [{ sku: "B", qty: 3, price: 10 }] }, R1);
  await call(base, "POST", "/api/sales/" + s1.body.value.receiptNo + "/return", { lines: [{ sku: "A", qty: 1 }], reason: "x" }, R1);
  const lay = await call(base, "POST", "/api/layaways", { items: [{ sku: "A", qty: 4, price: 10 }], who: "Mr Smith", phone: "555", method: "Cash", deposit: 20, cashIn: 20 }, R1);
  assert.equal(lay.status, 201, JSON.stringify(lay.body));
}
const report = async (base) => (await call(base, "GET", `/api/reports/daily?date=${today()}`, undefined, R1)).body.value;
const count = (db, t) => db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c;

test("a backup is a complete, checked copy, named by date and time", async () => {
  await withServer(async ({ db, base, dbPath }) => {
    await trade(base);
    const dir = path.join(path.dirname(dbPath), "backups");
    const r = backup.backupNow(db, { dataDir: path.dirname(dbPath), now: new Date(2026, 10, 14, 21, 5, 9) });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.name, "pos-2026-11-14-210509.db");
    assert.deepEqual([r.counts.products, r.counts.sales, r.counts.returns, r.counts.layaways, r.counts.shifts], [2, 2, 1, 1, 1]);
    assert.equal(r.counts.audit_log, count(db, "audit_log"));
    assert.ok(fs.existsSync(path.join(dir, r.name)));
    assert.equal(backup.verifyFile(path.join(dir, r.name)).ok, true);
    // the live database was not disturbed
    assert.equal(count(db, "sales"), 2);
  });
});

test("a second place gets an identical copy; if it is missing, the first copy still stands and the problem is reported", async () => {
  await withServer(async ({ db, base, dbPath }) => {
    await trade(base);
    const dataDir = path.dirname(dbPath);
    const second = path.join(tempDir(), "usb", "pos-backups");
    const ok = backup.backupNow(db, { dataDir, config: { secondDir: second } });
    assert.equal(ok.ok, true);
    assert.equal(ok.secondOk, true);
    assert.equal(backup.listBackups(second).length, 1);
    assert.deepEqual(fs.readFileSync(path.join(second, ok.name)), fs.readFileSync(path.join(dataDir, "backups", ok.name)));

    // a "drive" that is really a file: cannot become a folder
    const blocker = path.join(tempDir(), "not-a-folder");
    fs.writeFileSync(blocker, "x");
    const bad = backup.backupNow(db, { dataDir, config: { secondDir: path.join(blocker, "sub") }, now: new Date(Date.now() + 5000) });
    assert.equal(bad.ok, true, "the first copy is still made");
    assert.equal(bad.secondOk, false);
    assert.ok(bad.secondError);
  });
});

test("old backups are cleared away, keeping the newest few", async () => {
  await withServer(async ({ db, dbPath }) => {
    const dataDir = path.dirname(dbPath);
    for (let d = 1; d <= 6; d++) backup.backupNow(db, { dataDir, config: { keep: 3 }, now: new Date(2026, 10, d, 21, 0, 0) });
    const left = backup.listBackups(path.join(dataDir, "backups")).map((b) => b.name);
    assert.deepEqual(left, ["pos-2026-11-06-210000.db", "pos-2026-11-05-210000.db", "pos-2026-11-04-210000.db"]);
  });
});

test("when is a backup due: first ever, after the evening hour, never twice in a day, and catch up after the PC was off", () => {
  const dir = tempDir();
  const now = (d, h) => new Date(2026, 10, d, h, 0, 0);
  assert.equal(backup.isDue(dir, 21, now(10, 9)), true, "no backup yet");
  fs.writeFileSync(path.join(dir, "pos-2026-11-10-210000.db"), "x");
  assert.equal(backup.isDue(dir, 21, now(10, 22)), false, "already done today");
  assert.equal(backup.isDue(dir, 21, now(11, 9)), false, "tomorrow morning: wait for the evening");
  assert.equal(backup.isDue(dir, 21, now(11, 21)), true, "tomorrow evening");
  assert.equal(backup.isDue(dir, 21, now(12, 8)), true, "the PC was off for a day: catch up straight away");
});

test("a backup taken while the shop keeps selling is still consistent", async () => {
  await withServer(async ({ db, base, dbPath }) => {
    await call(base, "POST", "/api/products", { sku: "A", name: "A", stock: 500, price: 10, cost: 4, barcode: "", category: "T" });
    const dataDir = path.dirname(dbPath);
    const sells = Array.from({ length: 40 }, () => call(base, "POST", "/api/sales", { tender: "Card", items: [{ sku: "A", qty: 1, price: 10 }] }, R1));
    const results = [];
    for (let i = 0; i < 3; i++) { await new Promise((r) => setTimeout(r, 15)); results.push(backup.backupNow(db, { dataDir, now: new Date(Date.now() + i * 1000) })); }
    await Promise.all(sells);
    for (const r of results) {
      assert.equal(r.ok, true);
      const copy = openDatabase(path.join(dataDir, "backups", r.name));
      const sales = count(copy, "sales"), pays = count(copy, "payments");
      const stock = copy.prepare("SELECT stock FROM products").get().stock;
      assert.equal(sales, pays, "every sale in the copy has its payment");
      assert.equal(stock, 500 - sales, "stock in the copy matches the sales in the copy");
      copy.close();
    }
  });
});

test("RESTORE: after a disaster, the shop comes back exactly as it was, and the day's report matches", async () => {
  const dataDir = tempDir();
  const dbPath = path.join(dataDir, "pos.db");
  let before, backupFile, beforeCounts;
  // --- the shop trades, and a backup is made ---
  {
    const { start } = require("../index");
    const db = openDatabase(dbPath);
    const { server, port } = await start({ db, host: "127.0.0.1", port: 0 });
    const base = `http://127.0.0.1:${port}`;
    await trade(base);
    before = await report(base);
    const r = backup.backupNow(db, { dataDir });
    assert.equal(r.ok, true);
    backupFile = path.join(dataDir, "backups", r.name);
    beforeCounts = r.counts;
    // --- more sales happen after the backup, then the database is damaged ---
    await call(base, "POST", "/api/sales", { tender: "Card", items: [{ sku: "B", qty: 1, price: 10 }] }, R1);
    await new Promise((res) => server.close(res));
    db.close();
  }
  fs.writeFileSync(dbPath, "this is no longer a database");
  for (const x of ["-wal", "-shm"]) fs.rmSync(dbPath + x, { force: true });
  assert.throws(() => openDatabase(dbPath));

  // --- restore ---
  const out = spawnSync(process.execPath, [path.join(__dirname, "..", "restore.js"), backupFile], { env: { ...process.env, DB_PATH: dbPath }, encoding: "utf8" });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /Restored from/);
  assert.match(out.stdout, /2 sales/);
  assert.ok(fs.readdirSync(dataDir).some((n) => n.startsWith("before-restore-")), "the damaged file was kept, not deleted");

  // --- the shop is back ---
  const { start } = require("../index");
  const db = openDatabase(dbPath);
  const { server, port } = await start({ db, host: "127.0.0.1", port: 0 });
  const base = `http://127.0.0.1:${port}`;
  try {
    assert.deepEqual(await report(base), before, "the day's report is identical to the one before the disaster");
    assert.equal(count(db, "sales"), beforeCounts.sales);
    assert.equal(count(db, "products"), beforeCounts.products);
    assert.equal(count(db, "layaways"), 1);
    const shifts = (await call(base, "GET", "/api/shifts", undefined, R1)).body.shifts;
    assert.equal(shifts.length, 1);
    assert.equal(shifts[0].expected, before.byMethodCents.Cash / 100 + 100 - 0, "the drawer figure comes back too");
    // and the next receipt number carries on, with no repeats
    const next = await call(base, "POST", "/api/sales", { tender: "Card", items: [{ sku: "B", qty: 1, price: 10 }] }, R1);
    assert.equal(next.body.value.receiptNo, "R1-00003");
  } finally {
    await new Promise((res) => server.close(res));
    db.close();
  }
});

test("restore refuses a damaged backup, a missing file, and a running server, and changes nothing", async () => {
  const dataDir = tempDir();
  const dbPath = path.join(dataDir, "pos.db");
  const db = openDatabase(dbPath);
  db.prepare("INSERT INTO settings (key, value, created_at, updated_at) VALUES ('marker', '1', 'x', 'x')").run();
  const good = backup.backupNow(db, { dataDir });
  db.close();
  const goodFile = path.join(dataDir, "backups", good.name);
  const originalBytes = fs.readFileSync(dbPath);

  const junk = path.join(dataDir, "junk.db");
  fs.writeFileSync(junk, "not a database at all");
  const a = backup.restoreBackup(junk, dbPath);
  assert.equal(a.ok, false);
  assert.match(a.error, /not usable/);
  assert.equal(backup.restoreBackup(path.join(dataDir, "nope.db"), dbPath).ok, false);
  assert.deepEqual(fs.readFileSync(dbPath), originalBytes, "nothing was touched");

  // a server that is running (a stand-in process, with its number in server.pid)
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"]);
  try {
    fs.writeFileSync(path.join(dataDir, "server.pid"), String(child.pid));
    const b = backup.restoreBackup(goodFile, dbPath);
    assert.equal(b.ok, false);
    assert.match(b.error, /server is running/);
    assert.deepEqual(fs.readFileSync(dbPath), originalBytes);
  } finally {
    child.kill();
  }
  // a leftover pid file from a crash does not block a restore
  fs.writeFileSync(path.join(dataDir, "server.pid"), "999999");
  assert.equal(backup.restoreBackup(goodFile, dbPath).ok, true);
});

test("the restore command lists the backups that exist", async () => {
  const dataDir = tempDir();
  const dbPath = path.join(dataDir, "pos.db");
  const db = openDatabase(dbPath);
  backup.backupNow(db, { dataDir, now: new Date(2026, 10, 14, 21, 0, 0) });
  db.close();
  const out = spawnSync(process.execPath, [path.join(__dirname, "..", "restore.js")], { env: { ...process.env, DB_PATH: dbPath }, encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /pos-2026-11-14-210000\.db/);
});

test("managers can see the backups and make one now; the server answers with the result", async () => {
  await withServer(async ({ base, dbPath }) => {
    await call(base, "POST", "/api/products", { sku: "A", name: "A", stock: 5, price: 10, cost: 4, barcode: "", category: "T" });
    const none = (await call(base, "GET", "/api/backups")).body;
    assert.deepEqual(none.backups, []);
    assert.equal(none.newestAt, null);
    const made = await call(base, "POST", "/api/backups");
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.value.ok, true);
    const now = (await call(base, "GET", "/api/backups")).body;
    assert.equal(now.backups.length, 1);
    assert.equal(now.last.name, made.body.value.name);
    assert.ok(fs.existsSync(path.join(path.dirname(dbPath), "backups", now.backups[0].name)));
  });
});

// ---- ported from the single-computer till: a copy after every change, several places, a folder check ----

test("several backup places each get an identical copy, and one missing drive does not stop the others", async () => {
  await withServer(async ({ db, base, dbPath }) => {
    await trade(base);
    const dataDir = path.dirname(dbPath);
    const usb = path.join(tempDir(), "usb"), cloud = path.join(tempDir(), "cloud");
    const blocker = path.join(tempDir(), "not-a-folder");
    fs.writeFileSync(blocker, "x");
    const cfg = backup.readConfig(dataDir, {});
    assert.deepEqual(cfg.copyDirs, [], "nothing set yet");
    fs.writeFileSync(path.join(dataDir, "backup.json"), JSON.stringify({ secondDir: usb, moreDirs: [cloud, `"${path.join(blocker, "x")}"`] }));
    const cfg2 = backup.readConfig(dataDir, {});
    assert.equal(cfg2.copyDirs.length, 3, "quotes pasted from Windows are removed, places are listed once");
    const r = backup.backupNow(db, { dataDir });
    assert.equal(r.ok, true);
    assert.equal(r.secondOk, false, "one place failed");
    assert.match(r.secondError, /not-a-folder/);
    assert.deepEqual(r.copies.map((c) => c.ok), [true, true, false]);
    for (const d of [usb, cloud]) assert.equal(backup.listBackups(d).length, 1);
  });
});

test("backup places must be different folders, not inside each other", () => {
  const base = tempDir();
  const ok = backup.checkFolders({ dir: path.join(base, "data", "backups"), copyDirs: [path.join(base, "usb"), path.join(base, "cloud")] });
  assert.equal(ok.ok, true);
  const same = backup.checkFolders({ dir: path.join(base, "data", "backups"), copyDirs: [path.join(base, "data", "backups")] });
  assert.equal(same.ok, false);
  const inside = backup.checkFolders({ dir: path.join(base, "data", "backups"), copyDirs: [path.join(base, "usb"), path.join(base, "usb", "more")] });
  assert.equal(inside.ok, false);
  assert.match(inside.error, /different places/);
  const insideMain = backup.checkFolders({ dir: path.join(base, "data", "backups"), copyDirs: [path.join(base, "data")] });
  assert.equal(insideMain.ok, false);
});

test("the latest copy is a checked, complete file in every place, and the daily list ignores it", async () => {
  await withServer(async ({ db, base, dbPath }) => {
    await trade(base);
    const dataDir = path.dirname(dbPath);
    const usb = path.join(tempDir(), "usb");
    const bad = path.join(tempDir(), "not-a-folder"); fs.writeFileSync(bad, "x");
    const r = backup.saveLatest(db, { dataDir, config: { copyDirs: [usb, path.join(bad, "sub")] } });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.places.map((p) => p.ok), [true, true, false]);
    for (const d of [path.join(dataDir, "backups"), usb]) {
      const f = path.join(d, backup.LATEST_NAME);
      const v = backup.verifyFile(f);
      assert.equal(v.ok, true);
      assert.deepEqual([v.counts.products, v.counts.sales], [2, 2]);
      assert.equal(backup.listBackups(d).length, 0, "pos-latest.db is not one of the dated daily copies");
      assert.equal(fs.readdirSync(d).some((n) => n.endsWith(".tmp")), false, "no half-written files are left");
    }
    // it replaces itself: the old state is gone, the new one is there
    await call(base, "POST", "/api/sales", { tender: "Card", items: [{ sku: "B", qty: 1, price: 10 }] }, R1);
    backup.saveLatest(db, { dataDir, config: { copyDirs: [usb] } });
    assert.equal(backup.verifyFile(path.join(usb, backup.LATEST_NAME)).counts.sales, 3);
    // and the daily copies still follow their own rules
    assert.equal(backup.backupNow(db, { dataDir }).ok, true);
    assert.equal(backup.listBackups(path.join(dataDir, "backups")).length, 1);
  });
});

test("changes are gathered: many changes in a burst make one save, and a later change is saved too", async () => {
  await withServer(async ({ db, dbPath }) => {
    const dataDir = path.dirname(dbPath);
    const results = [];
    const cb = backup.startChangeBackup(db, { dataDir, delayMs: 30, minGapMs: 120, onResult: (r) => results.push(r) });
    for (let i = 0; i < 25; i++) cb.notify();
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(results.length, 1, "a burst of 25 changes is one save");
    cb.notify();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(results.length, 1, "not more often than the minimum gap");
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(results.length, 2, "the change made inside the gap is saved once the gap has passed");
    cb.flush();
    assert.equal(results.length, 2, "nothing changed, so flush saves nothing");
    cb.notify(); cb.flush();
    assert.equal(results.length, 3, "flush saves a waiting change at once (used when the server stops)");
    cb.notify(); cb.stop();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(results.length, 3, "stopped");
    assert.ok(results.every((r) => r.ok));
  });
});

test("the server saves the latest copy after a sale or an edit, but not after reads, refusals or sign-in", async () => {
  const dataDir = tempDir();
  const dbPath = path.join(dataDir, "pos.db");
  const db = openDatabase(dbPath);
  const cb = backup.startChangeBackup(db, { dataDir, delayMs: 20, minGapMs: 0 });
  const { start } = require("../index");
  const { server, port } = await start({ db, host: "127.0.0.1", port: 0, onChange: cb.notify });
  const base = `http://127.0.0.1:${port}`;
  const latest = path.join(dataDir, "backups", backup.LATEST_NAME);
  const settle = () => new Promise((r) => setTimeout(r, 120));
  try {
    await call(base, "GET", "/api/health");
    await call(base, "GET", "/api/products", undefined, R1);
    await call(base, "POST", "/api/login", { staffId: "nobody", pin: "0000" });
    await call(base, "POST", "/api/sales", { tender: "Cash", items: [] }, R1); // refused: nothing to sell
    await settle();
    assert.equal(fs.existsSync(latest), false, "nothing changed, nothing saved");

    const made = await call(base, "POST", "/api/products", { sku: "A", name: "Item A", stock: 5, price: 10, cost: 4, barcode: "", category: "T" });
    assert.equal(made.status, 201);
    await settle();
    assert.equal(backup.verifyFile(latest).counts.products, 1, "an edit is saved");
    await call(base, "POST", "/api/shifts/open", { float: 50 }, R1);
    const sale = await call(base, "POST", "/api/sales", { tender: "Card", items: [{ sku: "A", qty: 2, price: 10 }] }, R1);
    assert.equal(sale.status, 201);
    await settle();
    assert.equal(backup.verifyFile(latest).counts.sales, 1, "a sale is saved");
    // a copy from the latest file brings back the sale
    const copy = openDatabase(latest);
    assert.equal(copy.prepare("SELECT stock FROM products WHERE sku = 'A'").get().stock, 3);
    copy.close();
  } finally {
    cb.stop();
    await new Promise((res) => server.close(res));
    db.close();
  }
});

test("restore.js lists the latest copy, and it can be restored like any other backup", async () => {
  const dataDir = tempDir();
  const dbPath = path.join(dataDir, "pos.db");
  const db = openDatabase(dbPath);
  db.prepare("INSERT INTO products (sku, name, category, stock, price_cents, cost_cents, created_at, updated_at) VALUES ('Z', 'Zed', 'T', 1, 100, 50, '2026-01-01', '2026-01-01')").run();
  const usb = path.join(tempDir(), "usb");
  fs.writeFileSync(path.join(dataDir, "backup.json"), JSON.stringify({ secondDir: usb }));
  assert.equal(backup.saveLatest(db, { dataDir }).ok, true);
  db.close();
  for (const x of ["", "-wal", "-shm"]) fs.rmSync(dbPath + x, { force: true });
  const list = spawnSync(process.execPath, [path.join(__dirname, "..", "restore.js")], { env: { ...process.env, DB_PATH: dbPath }, encoding: "utf8" });
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /pos-latest\.db/);
  assert.ok(list.stdout.includes(usb));
  const out = spawnSync(process.execPath, [path.join(__dirname, "..", "restore.js"), path.join(usb, backup.LATEST_NAME)], { env: { ...process.env, DB_PATH: dbPath }, encoding: "utf8" });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  const back = openDatabase(dbPath);
  assert.equal(back.prepare("SELECT name FROM products WHERE sku = 'Z'").get().name, "Zed");
  back.close();
});

test("check-backup.js reports good and bad places", () => {
  const dataDir = tempDir();
  const usb = path.join(tempDir(), "usb");
  const bad = path.join(tempDir(), "not-a-folder"); fs.writeFileSync(bad, "x");
  const run = (cfg) => {
    fs.writeFileSync(path.join(dataDir, "backup.json"), JSON.stringify(cfg));
    return spawnSync(process.execPath, [path.join(__dirname, "..", "check-backup.js")], { env: { ...process.env, DB_PATH: path.join(dataDir, "pos.db") }, encoding: "utf8" });
  };
  const good = run({ secondDir: usb });
  assert.equal(good.status, 0, good.stdout);
  assert.match(good.stdout, /OK\s+.*usb/);
  assert.equal(fs.readdirSync(usb).length, 0, "the test file is removed again");
  const broken = run({ secondDir: path.join(bad, "x") });
  assert.equal(broken.status, 1);
  assert.match(broken.stdout, /FAILED/);
  const nested = run({ secondDir: path.join(dataDir, "backups", "inner") });
  assert.equal(nested.status, 1);
  assert.match(nested.stdout, /different places/);
  assert.equal(run({}).status, 1, "no second place is flagged");
});

test("set-backup.js saves the second place, keeps other settings, and refuses bad places", () => {
  const dataDir = tempDir();
  const env = { ...process.env, DB_PATH: path.join(dataDir, "pos.db") };
  const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, "..", "set-backup.js"), ...args], { env, encoding: "utf8" });
  fs.writeFileSync(path.join(dataDir, "backup.json"), JSON.stringify({ keep: 45, hour: 20 }));
  const usb = path.join(tempDir(), "usb"), cloud = path.join(tempDir(), "cloud");

  const ok = run(`"${usb}"`, cloud);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, "backup.json"), "utf8"));
  assert.equal(saved.secondDir, usb, "quotes from a pasted path are removed");
  assert.deepEqual(saved.moreDirs, [cloud]);
  assert.equal(saved.keep, 45, "other settings are kept");
  assert.equal(saved.hour, 20);
  assert.deepEqual(backup.readConfig(dataDir, {}).copyDirs, [usb, cloud]);

  const single = run(usb);
  assert.equal(single.status, 0);
  assert.equal("moreDirs" in JSON.parse(fs.readFileSync(path.join(dataDir, "backup.json"), "utf8")), false, "a single place clears the extra list");

  const before = fs.readFileSync(path.join(dataDir, "backup.json"), "utf8");
  const nested = run(path.join(dataDir, "backups", "inner"));
  assert.equal(nested.status, 1);
  assert.match(nested.stdout, /different places/);
  const blocker = path.join(tempDir(), "file"); fs.writeFileSync(blocker, "x");
  const unwritable = run(path.join(blocker, "sub"));
  assert.equal(unwritable.status, 1);
  assert.match(unwritable.stdout, /NOT SAVED/);
  assert.equal(run().status, 1, "no folder given");
  assert.equal(fs.readFileSync(path.join(dataDir, "backup.json"), "utf8"), before, "a refused place changes nothing");
});

test("backup status tells the till about the latest copy and every place", async () => {
  await withServer(async ({ db, base, dbPath }) => {
    const dataDir = path.dirname(dbPath);
    const usb = path.join(tempDir(), "usb"), cloud = path.join(tempDir(), "cloud");
    fs.writeFileSync(path.join(dataDir, "backup.json"), JSON.stringify({ secondDir: usb, moreDirs: [cloud] }));
    const before = (await call(base, "GET", "/api/backups")).body;
    assert.deepEqual(before.copyDirs, [usb, cloud]);
    assert.equal(before.latestAt, null, "nothing saved after a change yet");
    assert.equal(backup.saveLatest(db, { dataDir }).ok, true);
    const after = (await call(base, "GET", "/api/backups")).body;
    assert.ok(Date.now() - new Date(after.latestAt).getTime() < 60000, "the time of the last saved change is reported");
    assert.equal(after.latestProblem, null);
  });
});
