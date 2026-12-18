const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { withServer } = require("./helpers");
const { safeFilePath } = require("../index");

function rawGet(port, urlPath) {
  return new Promise((resolve, reject) => {
    http.get({ hostname: "127.0.0.1", port, path: urlPath }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on("error", reject);
  });
}

test("static file serving returns the POS and blocks ../ traversal", async () => {
  await withServer(async ({ base }) => {
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(html, /<div id="app">/);

    const css = await fetch(`${base}/styles.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get("content-type"), /text\/css/);

    const port = Number(new URL(base).port);
    const blocked = [
      "/../package.json",
      "/..%2Fserver%2Fdb.js",
      "/%2e%2e/server/db.js",
      "/js/../../server/db.js"
    ];
    for (const p of blocked) {
      const status = await rawGet(port, p);
      assert.ok(status === 403 || status === 404, `${p} should be blocked, got ${status}`);
    }
  });
});

test("safeFilePath rejects parent segments", () => {
  assert.equal(safeFilePath("/../secret"), null);
  assert.equal(safeFilePath("/foo/../../etc/passwd"), null);
  assert.ok(safeFilePath("/index.html").endsWith("index.html"));
});

test("private files are not served to registers", async () => {
  await withServer(async ({ base }) => {
    for (const p of ["/data/pos.db", "/server/db.js", "/demo/hardware-shop.json", "/README.md", "/.cursor/rules/pos-rules.mdc", "/.gitignore"]) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 404, `${p} should be 404, got ${r.status}`);
    }
    for (const p of ["/", "/index.html", "/app.js", "/js/setup.js", "/setup.css"]) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 200, `${p} should be 200, got ${r.status}`);
    }
  });
});
