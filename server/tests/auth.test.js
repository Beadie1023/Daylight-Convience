const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { withServer } = require("./helpers");
const { SessionStore, LoginThrottle, legacyHash, checkPinRules, SESSION_IDLE_MS } = require("../auth");
const { resetPinByName } = require("../staff");

function call(base, method, path, body, headers = {}) {
  return fetch(`${base}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
}
const bearer = (t) => ({ Authorization: `Bearer ${t}` });

async function shopWithStaff(base) {
  const boss = await call(base, "POST", "/api/staff", { name: "Boss", role: "manager", pin: "482915" });
  const till = await call(base, "POST", "/api/staff", { name: "Till Person", role: "cashier", pin: "739204" });
  assert.equal(boss.status, 201);
  assert.equal(till.status, 201);
  return { bossId: boss.body.value.id, tillId: till.body.value.id };
}
async function signIn(base, staffId, pin) {
  const r = await call(base, "POST", "/api/login", { staffId, pin });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.token;
}

test("PIN rules: 4 to 8 digits, no easy ones", () => {
  assert.equal(checkPinRules("482915"), null);
  for (const bad of ["123", "123456789", "abcd", "1111", "1234", "12345678", "", "0000"]) {
    assert.ok(checkPinRules(bad), `${bad} should be refused`);
  }
});

test("staff: add, list without secrets, audit, duplicate names and bad PINs refused", async () => {
  await withServer(async ({ db, base }) => {
    const { bossId } = await shopWithStaff(base);
    const list = await call(base, "GET", "/api/staff");
    assert.equal(list.body.staff.length, 2);
    assert.deepEqual(Object.keys(list.body.staff[0]).sort(), ["hasPin", "id", "name", "role"]);
    assert.equal((await call(base, "POST", "/api/staff", { name: "boss", role: "cashier", pin: "573920" })).status, 409);
    assert.equal((await call(base, "POST", "/api/staff", { name: "X", role: "cashier", pin: "1234" })).status, 400);
    assert.equal((await call(base, "POST", "/api/staff", { name: "X", role: "king", pin: "573920" })).status, 400);
    const raw = db.prepare("SELECT pin_hash FROM staff WHERE id = ?").get(bossId).pin_hash;
    assert.ok(raw.startsWith("scrypt:"));
    assert.ok(!raw.includes("482915"));
    const detail = db.prepare("SELECT detail FROM audit_log WHERE action = 'staff added'").all().map((r) => r.detail).join(" ");
    assert.ok(!detail.includes("482915"), "the PIN must never reach the audit log");
  });
});

test("login: right PIN works, wrong PIN refused, five wrong PINs lock that person out", async () => {
  await withServer(async ({ db, base }) => {
    const { tillId, bossId } = await shopWithStaff(base);
    assert.equal((await call(base, "POST", "/api/login", { staffId: tillId, pin: "000000" })).status, 401);
    for (let i = 0; i < 3; i++) await call(base, "POST", "/api/login", { staffId: tillId, pin: "111222" });
    const fifth = await call(base, "POST", "/api/login", { staffId: tillId, pin: "111222" });
    assert.equal(fifth.status, 429);
    assert.equal((await call(base, "POST", "/api/login", { staffId: tillId, pin: "739204" })).status, 429, "even the right PIN waits");
    assert.equal((await call(base, "POST", "/api/login", { staffId: bossId, pin: "482915" })).status, 200, "other people are unaffected");
    assert.equal((await call(base, "POST", "/api/login", { staffId: 9999, pin: "482915" })).status, 401);
    assert.ok(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'login failed'").get().c >= 5);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'login locked'").get().c, 1);
  });
});

test("PINs saved by the old till still work and are upgraded on first sign-in", async () => {
  await withServer(async ({ db, base }) => {
    const salt = "abcdef0123456789abcdef01";
    const ts = new Date().toISOString();
    const info = db.prepare("INSERT INTO staff (name, role, pin_hash, pin_salt, active, created_at, updated_at) VALUES ('Old Manager','manager',?,?,1,?,?)")
      .run(legacyHash("586204", salt), salt, ts, ts);
    const id = Number(info.lastInsertRowid);
    assert.equal((await call(base, "POST", "/api/login", { staffId: id, pin: "000000" })).status, 401);
    await signIn(base, id, "586204");
    assert.ok(db.prepare("SELECT pin_hash FROM staff WHERE id = ?").get(id).pin_hash.startsWith("scrypt:"));
    await signIn(base, id, "586204"); // and still works after the upgrade
  });
});

test("sign-in is off by default: no token needed, as before", async () => {
  await withServer(async ({ base }) => {
    assert.equal((await call(base, "GET", "/api/products")).status, 200);
    assert.equal((await call(base, "GET", "/api/auth/status")).body.requireSignIn, false);
  });
});

test("cannot require sign-in until a manager with a PIN exists", async () => {
  await withServer(async ({ base }) => {
    const cur = (await call(base, "GET", "/api/settings")).body.settings;
    const r = await call(base, "PUT", "/api/settings", { ...cur, requireSignIn: true });
    assert.equal(r.status, 400);
    assert.match(r.body.errors[0], /manager/i);
    await shopWithStaff(base);
    assert.equal((await call(base, "PUT", "/api/settings", { ...cur, requireSignIn: true })).status, 200);
  });
});

test("with sign-in required: no token = 401, cashier limits, manager can do everything, name comes from the session", async () => {
  await withServer(async ({ db, base }) => {
    const { bossId, tillId } = await shopWithStaff(base);
    const cur = (await call(base, "GET", "/api/settings")).body.settings;
    await call(base, "PUT", "/api/settings", { ...cur, requireSignIn: true });

    // public things stay public
    assert.equal((await call(base, "GET", "/api/health")).status, 200);
    assert.equal((await call(base, "GET", "/api/staff")).status, 200);
    assert.equal((await call(base, "GET", "/api/settings")).status, 200);
    // everything else needs a token
    for (const [m, p, b] of [["GET", "/api/products"], ["GET", "/api/customers"], ["POST", "/api/products", { sku: "A", name: "A" }], ["POST", "/api/customers", { name: "A" }], ["PUT", "/api/settings", cur], ["POST", "/api/staff", { name: "Z", pin: "573920" }]]) {
      assert.equal((await call(base, m, p, b)).status, 401, `${m} ${p}`);
    }
    assert.equal((await call(base, "GET", "/api/products", undefined, bearer("made-up-token"))).status, 401);

    const cashier = await signIn(base, tillId, "739204");
    assert.equal((await call(base, "GET", "/api/products", undefined, bearer(cashier))).status, 200);
    const item = { sku: "S1", name: "Thing", stock: 1, cost: 1, price: 2, barcode: "", category: "" };
    assert.equal((await call(base, "POST", "/api/products", item, bearer(cashier))).status, 403);
    assert.equal((await call(base, "PUT", "/api/settings", cur, bearer(cashier))).status, 403);
    assert.equal((await call(base, "POST", "/api/staff", { name: "Z", pin: "573920" }, bearer(cashier))).status, 403);
    const cust = await call(base, "POST", "/api/customers", { name: "Walk Up" }, { ...bearer(cashier), "X-Actor": "Forged Name" });
    assert.equal(cust.status, 201);
    const logged = db.prepare("SELECT staff_name FROM audit_log WHERE action = 'customer added'").get();
    assert.equal(logged.staff_name, "Till Person", "a forged X-Actor header is ignored");

    const manager = await signIn(base, bossId, "482915");
    assert.equal((await call(base, "POST", "/api/products", item, bearer(manager))).status, 201);
    assert.equal(db.prepare("SELECT staff_name FROM audit_log WHERE action = 'item added'").get().staff_name, "Boss");
    assert.equal((await call(base, "PUT", "/api/settings", { ...cur, requireSignIn: true, shopName: "Renamed" }, bearer(manager))).status, 200);
    assert.ok(db.prepare("SELECT detail FROM audit_log WHERE action = 'settings saved' ORDER BY id DESC").get().detail.includes("shopName"));
  });
});

test("logout ends the session; removing someone ends theirs and blocks new sign-ins", async () => {
  await withServer(async ({ base }) => {
    const { bossId, tillId } = await shopWithStaff(base);
    const cur = (await call(base, "GET", "/api/settings")).body.settings;
    await call(base, "PUT", "/api/settings", { ...cur, requireSignIn: true });
    const manager = await signIn(base, bossId, "482915");
    const cashier = await signIn(base, tillId, "739204");
    assert.equal((await call(base, "GET", "/api/auth/status", undefined, bearer(cashier))).body.me.name, "Till Person");
    assert.equal((await call(base, "POST", "/api/staff/" + tillId + "/remove", {}, bearer(manager))).status, 200);
    assert.equal((await call(base, "GET", "/api/products", undefined, bearer(cashier))).status, 401, "removed person is signed out");
    assert.equal((await call(base, "POST", "/api/login", { staffId: tillId, pin: "739204" })).status, 401);
    await call(base, "POST", "/api/logout", {}, bearer(manager));
    assert.equal((await call(base, "GET", "/api/products", undefined, bearer(manager))).status, 401);
  });
});

test("always keep a manager; you cannot remove yourself; role and PIN changes", async () => {
  await withServer(async ({ db, base }) => {
    const { bossId, tillId } = await shopWithStaff(base);
    const manager = await signIn(base, bossId, "482915");
    assert.equal((await call(base, "PUT", `/api/staff/${bossId}`, { role: "cashier" }, bearer(manager))).status, 409);
    assert.equal((await call(base, "POST", `/api/staff/${bossId}/remove`, {}, bearer(manager))).status, 409);
    // promote someone, then you may step down
    assert.equal((await call(base, "PUT", `/api/staff/${tillId}`, { role: "manager" }, bearer(manager))).status, 200);
    assert.equal((await call(base, "PUT", `/api/staff/${bossId}`, { role: "cashier" }, bearer(manager))).status, 200);
    // PIN change: new PIN works, old does not, and the PIN never reaches the audit log
    assert.equal((await call(base, "PUT", `/api/staff/${tillId}`, { pin: "951038" })).status, 200);
    assert.equal((await call(base, "POST", "/api/login", { staffId: tillId, pin: "739204" })).status, 401);
    await signIn(base, tillId, "951038");
    assert.ok(!db.prepare("SELECT group_concat(detail) AS d FROM audit_log").get().d.includes("951038"));
    assert.equal((await call(base, "PUT", `/api/staff/${tillId}`, { pin: "1111" })).status, 400);
  });
});

test("an expired session is refused; wrong-PIN lock ends after its time", () => {
  let clock = 1000;
  const sessions = new SessionStore(() => clock);
  const token = sessions.create({ id: 1, name: "A", role: "manager" });
  clock += SESSION_IDLE_MS - 1000;
  assert.ok(sessions.get(token), "still valid, and that use counts as activity");
  clock += SESSION_IDLE_MS - 1000;
  assert.ok(sessions.get(token), "activity extended it");
  clock += SESSION_IDLE_MS + 1;
  assert.equal(sessions.get(token), null);

  const t = new LoginThrottle(() => clock);
  for (let i = 0; i < 5; i++) t.fail("k");
  assert.ok(t.lockedFor("k") > 0);
  clock += 5 * 60 * 1000 + 1;
  assert.equal(t.lockedFor("k"), 0);
});

test("command-line PIN reset works for a forgotten manager PIN and is audited", async () => {
  await withServer(async ({ db, base }) => {
    const { bossId } = await shopWithStaff(base);
    assert.equal(resetPinByName(db, "nobody", "573920").ok, false);
    assert.equal(resetPinByName(db, "boss", "1234").ok, false);
    assert.equal(resetPinByName(db, "BOSS", "573920").ok, true);
    await signIn(base, bossId, "573920");
    assert.equal((await call(base, "POST", "/api/login", { staffId: bossId, pin: "482915" })).status, 401);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'pin reset'").get().c, 1);
  });
});

test("a manager who steps down loses manager rights straight away", async () => {
  await withServer(async ({ base }) => {
    const { bossId, tillId } = await shopWithStaff(base);
    const cur = (await call(base, "GET", "/api/settings")).body.settings;
    await call(base, "PUT", "/api/settings", { ...cur, requireSignIn: true });
    const boss = await signIn(base, bossId, "482915");
    await call(base, "PUT", `/api/staff/${tillId}`, { role: "manager" }, bearer(boss));
    assert.equal((await call(base, "PUT", `/api/staff/${bossId}`, { role: "cashier" }, bearer(boss))).status, 200);
    assert.equal((await call(base, "POST", "/api/staff", { name: "New", role: "cashier", pin: "573920" }, bearer(boss))).status, 403);
    assert.equal((await call(base, "GET", "/api/auth/status", undefined, bearer(boss))).body.me.role, "cashier");
  });
});

test("starter data files are blanked once sign-in is required", async () => {
  await withServer(async ({ base }) => {
    const open = await (await fetch(`${base}/inventory-seed.js`)).text();
    assert.ok(open.length > 1000, "real starter file while sign-in is off");
    await shopWithStaff(base);
    const cur = (await call(base, "GET", "/api/settings")).body.settings;
    await call(base, "PUT", "/api/settings", { ...cur, requireSignIn: true });
    for (const f of ["inventory-seed.js", "customers-seed.js"]) {
      const body = await (await fetch(`${base}/${f}`)).text();
      assert.ok(body.length < 100 && body.includes("= [];"), `${f} should be an empty stub`);
    }
  });
});
