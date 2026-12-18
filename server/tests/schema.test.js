const { test } = require("node:test");
const assert = require("node:assert/strict");
const { openDatabase, listTableNames, applyMigrations, MIGRATIONS, nextDocumentNumber } = require("../db");
const { tempDbPath } = require("./helpers");

const REQUIRED = [
  "products", "customers", "sales", "sale_lines", "payments", "returns",
  "holds", "layaways", "quotes", "shifts", "drawer_events", "receiving", "stock_counts",
  "settings", "registers", "staff", "audit_log"
];

test("schema creation makes the Stage 1 tables with cents and timestamps", () => {
  const db = openDatabase(tempDbPath());
  const names = listTableNames(db);
  for (const t of REQUIRED) {
    assert.ok(names.includes(t), `missing table ${t}`);
  }
  assert.ok(names.includes("document_counters"));
  assert.ok(names.includes("schema_migrations"));

  const productCols = db.prepare("PRAGMA table_info(products)").all().map((c) => c.name);
  assert.ok(productCols.includes("price_cents"));
  assert.ok(productCols.includes("cost_cents"));
  assert.ok(productCols.includes("created_at"));
  assert.ok(productCols.includes("updated_at"));
  assert.ok(productCols.includes("active"));

  const customerCols = db.prepare("PRAGMA table_info(customers)").all().map((c) => c.name);
  assert.ok(customerCols.includes("active"));
  assert.ok(customerCols.includes("created_at"));

  const saleCols = db.prepare("PRAGMA table_info(sales)").all().map((c) => c.name);
  assert.ok(saleCols.includes("register_id"));
  assert.ok(saleCols.includes("staff_id"));
  assert.ok(saleCols.includes("total_cents"));

  const auditCols = db.prepare("PRAGMA table_info(audit_log)").all().map((c) => c.name);
  assert.ok(auditCols.includes("staff_id"));
  assert.ok(auditCols.includes("register_id"));
  assert.ok(auditCols.includes("table_name"));
  assert.ok(auditCols.includes("record_id"));
  assert.ok(auditCols.includes("detail"));
  assert.ok(auditCols.includes("at"));

  const n = nextDocumentNumber(db, 1, "sale");
  assert.equal(n, "R1-00001");
  assert.equal(nextDocumentNumber(db, 1, "sale"), "R1-00002");
  assert.equal(nextDocumentNumber(db, 1, "layaway"), "R1-00001");
  db.close();
});

test("migrations run twice change nothing", () => {
  assert.equal(MIGRATIONS.length, 14);
  const db = openDatabase(tempDbPath());
  const count = () => db.prepare("SELECT COUNT(*) AS c FROM schema_migrations").get().c;
  const tables = () => listTableNames(db).join(",");
  assert.equal(count(), 14);
  const before = tables();
  applyMigrations(db);
  applyMigrations(db);
  assert.equal(count(), 14);
  assert.equal(tables(), before);
  db.close();
});
