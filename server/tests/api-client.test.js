const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createApi } = require("../../js/api");

function fakeStorage(initial = {}) {
  const data = { ...initial };
  return { getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => { data[k] = String(v); }, removeItem: (k) => { delete data[k]; }, data };
}

function fakeFetch(routes) {
  const calls = [];
  const fn = async (path, opts) => {
    calls.push({ path, opts });
    const r = routes[path];
    if (!r) return { ok: false, status: 404, json: async () => ({ error: "Not found" }) };
    return { ok: r.status ? r.status < 400 : true, status: r.status || 200, json: async () => r.body };
  };
  fn.calls = calls;
  return fn;
}

test("server mode is off by default and switches with ?useServer=1 / 0", () => {
  const storage = fakeStorage();
  assert.equal(createApi({ fetch: fakeFetch({}), storage, search: "" }).useServer(), false);
  assert.equal(createApi({ fetch: fakeFetch({}), storage, search: "?useServer=1" }).useServer(), true);
  // remembered on the next page load with no query string
  assert.equal(createApi({ fetch: fakeFetch({}), storage, search: "" }).useServer(), true);
  assert.equal(createApi({ fetch: fakeFetch({}), storage, search: "?x=1&useServer=0" }).useServer(), false);
  assert.equal(createApi({ fetch: fakeFetch({}), storage, search: "" }).useServer(), false);
});

test("getProducts and getCustomers read from the server; Walk-in is always present", async () => {
  const f = fakeFetch({
    "/api/products": { body: { products: [{ sku: "A", name: "A", price: 1 }] } },
    "/api/customers": { body: { customers: [{ id: "q1", name: "Pat" }] } }
  });
  const api = createApi({ fetch: f, storage: fakeStorage(), search: "" });
  assert.equal((await api.getProducts()).length, 1);
  const customers = await api.getCustomers();
  assert.equal(customers[0].id, "c1");
  assert.equal(customers[0].name, "Walk-in");
  assert.equal(customers.length, 2);
  // an existing c1 is not duplicated
  const f2 = fakeFetch({ "/api/customers": { body: { customers: [{ id: "c1", name: "Walk-in" }] } } });
  assert.equal((await createApi({ fetch: f2, storage: fakeStorage() }).getCustomers()).length, 1);
});

test("errors from the server become thrown errors with a message", async () => {
  const api = createApi({ fetch: fakeFetch({ "/api/products": { status: 500, body: { error: "Server error" } } }), storage: fakeStorage() });
  await assert.rejects(api.getProducts(), /Server error/);
});

test("the request helper sends a token when one exists and never when it does not", async () => {
  const f = fakeFetch({ "/api/x": { body: {} } });
  await createApi({ fetch: f, storage: fakeStorage() }).request("/api/x");
  assert.equal(f.calls[0].opts.headers.Authorization, undefined);
  const g = fakeFetch({ "/api/x": { body: {} } });
  await createApi({ fetch: g, storage: fakeStorage({ posToken: "abc" }) }).request("/api/x");
  assert.equal(g.calls[0].opts.headers.Authorization, "Bearer abc");
});

test("sign-in keeps the token in the tab's own storage and sends it on later requests", async () => {
  const tokenStorage = fakeStorage();
  const f = fakeFetch({
    "/api/login": { body: { token: "T123", staff: { id: 2, name: "Pat", role: "cashier" } } },
    "/api/products": { body: { products: [] } }
  });
  const api = createApi({ fetch: f, storage: fakeStorage(), tokenStorage });
  const who = await api.login(2, "739204");
  assert.equal(who.name, "Pat");
  assert.equal(tokenStorage.data.posToken, "T123");
  await api.getProducts();
  assert.equal(f.calls[1].opts.headers.Authorization, "Bearer T123");
  await api.logout().catch(() => {});
  assert.equal(tokenStorage.data.posToken, undefined);
});

test("only an expired sign-in asks the screen to sign in again, not a wrong PIN", async () => {
  let asked = 0;
  const f = fakeFetch({
    "/api/products": { status: 401, body: { error: "Please sign in.", code: "auth" } },
    "/api/login": { status: 401, body: { error: "Wrong PIN." } }
  });
  const api = createApi({ fetch: f, storage: fakeStorage(), onUnauthorized: () => { asked += 1; } });
  await assert.rejects(api.login(1, "000000"), /Wrong PIN/);
  assert.equal(asked, 0);
  await assert.rejects(api.getProducts(), /Please sign in/);
  assert.equal(asked, 1);
});
