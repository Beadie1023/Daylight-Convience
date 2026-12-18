/**
 * Opens the shop database and applies schema updates.
 *
 * One SQLite file (data/pos.db) is the only copy of stock, sales and
 * customers. WAL mode lets several registers read at once; foreign keys
 * keep related rows honest. Migrations are a numbered list so later
 * stages can add tables without rebuilding the file. Nothing is hard-deleted
 * here: tables have active flags or new rows for voids and returns.
 */

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const DEFAULT_DB_PATH = path.join(__dirname, "..", "data", "pos.db");

const MIGRATIONS = [
  {
    id: 1,
    name: "001_init",
    sql: `
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS registers (
        id INTEGER PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        prefix TEXT NOT NULL UNIQUE,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS staff (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        pin_hash TEXT,
        pin_salt TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS products (
        id INTEGER PRIMARY KEY,
        sku TEXT NOT NULL UNIQUE,
        barcode TEXT,
        alt TEXT,
        name TEXT NOT NULL,
        description TEXT,
        category TEXT,
        stock REAL NOT NULL DEFAULT 0,
        cost_cents INTEGER NOT NULL DEFAULT 0,
        price_cents INTEGER NOT NULL DEFAULT 0,
        unit TEXT,
        no_track INTEGER NOT NULL DEFAULT 0,
        tax_exempt INTEGER NOT NULL DEFAULT 0,
        tax_code TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS customers (
        id INTEGER PRIMARY KEY,
        external_id TEXT,
        name TEXT NOT NULL,
        phone TEXT,
        tax_id TEXT,
        notes TEXT,
        email TEXT,
        address TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sales (
        id INTEGER PRIMARY KEY,
        number TEXT NOT NULL UNIQUE,
        register_id INTEGER NOT NULL REFERENCES registers(id),
        staff_id INTEGER REFERENCES staff(id),
        customer_id INTEGER REFERENCES customers(id),
        customer_name TEXT,
        customer_tax_id TEXT,
        subtotal_cents INTEGER NOT NULL,
        tax_cents INTEGER NOT NULL,
        discount_cents INTEGER NOT NULL DEFAULT 0,
        total_cents INTEGER NOT NULL,
        tender TEXT,
        voided INTEGER NOT NULL DEFAULT 0,
        at TEXT NOT NULL,
        payload TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sale_lines (
        id INTEGER PRIMARY KEY,
        sale_id INTEGER NOT NULL REFERENCES sales(id),
        product_id INTEGER REFERENCES products(id),
        sku TEXT,
        name TEXT,
        qty REAL NOT NULL,
        unit_price_cents INTEGER NOT NULL,
        line_total_cents INTEGER NOT NULL,
        tax_cents INTEGER NOT NULL DEFAULT 0,
        discount_cents INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS payments (
        id INTEGER PRIMARY KEY,
        number TEXT,
        sale_id INTEGER REFERENCES sales(id),
        register_id INTEGER REFERENCES registers(id),
        staff_id INTEGER REFERENCES staff(id),
        method TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS returns (
        id INTEGER PRIMARY KEY,
        number TEXT NOT NULL UNIQUE,
        sale_id INTEGER REFERENCES sales(id),
        register_id INTEGER NOT NULL REFERENCES registers(id),
        staff_id INTEGER REFERENCES staff(id),
        total_cents INTEGER NOT NULL,
        payload TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS holds (
        id INTEGER PRIMARY KEY,
        number TEXT NOT NULL UNIQUE,
        name TEXT,
        register_id INTEGER NOT NULL REFERENCES registers(id),
        staff_id INTEGER REFERENCES staff(id),
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS layaways (
        id INTEGER PRIMARY KEY,
        number TEXT NOT NULL UNIQUE,
        register_id INTEGER NOT NULL REFERENCES registers(id),
        staff_id INTEGER REFERENCES staff(id),
        customer_id INTEGER REFERENCES customers(id),
        status TEXT NOT NULL,
        total_cents INTEGER NOT NULL,
        paid_cents INTEGER NOT NULL DEFAULT 0,
        payload TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS shifts (
        id INTEGER PRIMARY KEY,
        register_id INTEGER NOT NULL REFERENCES registers(id),
        staff_id INTEGER REFERENCES staff(id),
        opened_at TEXT NOT NULL,
        closed_at TEXT,
        open_cents INTEGER NOT NULL DEFAULT 0,
        close_cents INTEGER,
        expected_cents INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS drawer_events (
        id INTEGER PRIMARY KEY,
        register_id INTEGER NOT NULL REFERENCES registers(id),
        staff_id INTEGER REFERENCES staff(id),
        shift_id INTEGER REFERENCES shifts(id),
        kind TEXT NOT NULL,
        amount_cents INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS receiving (
        id INTEGER PRIMARY KEY,
        register_id INTEGER REFERENCES registers(id),
        staff_id INTEGER REFERENCES staff(id),
        supplier TEXT,
        invoice_no TEXT,
        payload TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stock_counts (
        id INTEGER PRIMARY KEY,
        register_id INTEGER REFERENCES registers(id),
        staff_id INTEGER REFERENCES staff(id),
        name TEXT,
        status TEXT,
        payload TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY,
        at TEXT NOT NULL,
        staff_id INTEGER REFERENCES staff(id),
        staff_name TEXT,
        register_id INTEGER REFERENCES registers(id),
        action TEXT NOT NULL,
        table_name TEXT,
        record_id TEXT,
        detail TEXT,
        created_at TEXT NOT NULL
      );
    `
  },
  {
    id: 2,
    name: "002_document_counters",
    sql: `
      CREATE TABLE IF NOT EXISTS document_counters (
        register_id INTEGER NOT NULL REFERENCES registers(id),
        doc_type TEXT NOT NULL,
        next_number INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (register_id, doc_type)
      );
    `
  },
  {
    id: 3,
    name: "003_row_versions",
    sql: `
      ALTER TABLE products ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE customers ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
    `
  },
  {
    id: 4,
    name: "004_holds_and_quotes",
    sql: `
      -- A held sale is never deleted: recalling it marks it "recalled".
      ALTER TABLE holds ADD COLUMN status TEXT NOT NULL DEFAULT 'open';
      ALTER TABLE holds ADD COLUMN staff_name TEXT;
      ALTER TABLE holds ADD COLUMN recalled_at TEXT;
      ALTER TABLE holds ADD COLUMN recalled_by TEXT;

      CREATE TABLE IF NOT EXISTS quotes (
        id INTEGER PRIMARY KEY,
        number TEXT NOT NULL UNIQUE,
        register_id INTEGER NOT NULL REFERENCES registers(id),
        staff_id INTEGER REFERENCES staff(id),
        staff_name TEXT,
        customer_ref TEXT,
        who TEXT,
        phone TEXT,
        tax_id TEXT,
        notes TEXT,
        valid_until TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        receipt_no TEXT,
        subtotal_cents INTEGER NOT NULL,
        vat_cents INTEGER NOT NULL,
        discount_cents INTEGER NOT NULL DEFAULT 0,
        total_cents INTEGER NOT NULL,
        payload TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `
  },
  {
    id: 5,
    name: "005_checkout",
    sql: `
      -- What a sale needs to be rebuilt, reprinted and reported on.
      ALTER TABLE sales ADD COLUMN client_ref TEXT;
      ALTER TABLE sales ADD COLUMN staff_name TEXT;
      ALTER TABLE sales ADD COLUMN customer_ref TEXT;
      ALTER TABLE sales ADD COLUMN held_name TEXT;
      ALTER TABLE sales ADD COLUMN quote_number TEXT;
      -- A register can safely send the same sale twice (for example after a dropped
      -- connection): the second copy is recognised by this reference and ignored.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_client_ref ON sales(client_ref) WHERE client_ref IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_sales_at ON sales(at);

      ALTER TABLE payments ADD COLUMN tendered_cents INTEGER;
      ALTER TABLE payments ADD COLUMN change_cents INTEGER;

      ALTER TABLE sale_lines ADD COLUMN exempt INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE sale_lines ADD COLUMN list_price_cents INTEGER;
      ALTER TABLE sale_lines ADD COLUMN cost_cents INTEGER;
    `
  },
  {
    id: 6,
    name: "006_returns_and_voids",
    sql: `
      -- A void keeps the sale; it only marks it, with who, when, where and why.
      ALTER TABLE sales ADD COLUMN void_reason TEXT;
      ALTER TABLE sales ADD COLUMN voided_by TEXT;
      ALTER TABLE sales ADD COLUMN voided_at TEXT;
      ALTER TABLE sales ADD COLUMN void_register TEXT;

      ALTER TABLE returns ADD COLUMN client_ref TEXT;
      ALTER TABLE returns ADD COLUMN staff_name TEXT;
      ALTER TABLE returns ADD COLUMN reason TEXT;
      ALTER TABLE returns ADD COLUMN ex_vat_cents INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE returns ADD COLUMN vat_cents INTEGER NOT NULL DEFAULT 0;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_returns_client_ref ON returns(client_ref) WHERE client_ref IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_returns_sale ON returns(sale_id);
      CREATE INDEX IF NOT EXISTS idx_returns_created ON returns(created_at);

      CREATE TABLE IF NOT EXISTS return_lines (
        id INTEGER PRIMARY KEY,
        return_id INTEGER NOT NULL REFERENCES returns(id),
        sale_line_id INTEGER REFERENCES sale_lines(id),
        sku TEXT NOT NULL,
        name TEXT NOT NULL,
        qty REAL NOT NULL,
        unit_price_cents INTEGER NOT NULL,
        exempt INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      -- How the refund was paid back, per method (it goes back the way the sale was paid).
      CREATE TABLE IF NOT EXISTS return_payments (
        id INTEGER PRIMARY KEY,
        return_id INTEGER NOT NULL REFERENCES returns(id),
        method TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
    `
  },
  {
    id: 7,
    name: "007_layaway",
    sql: `
      ALTER TABLE layaways ADD COLUMN client_ref TEXT;
      ALTER TABLE layaways ADD COLUMN staff_name TEXT;
      ALTER TABLE layaways ADD COLUMN due TEXT;
      ALTER TABLE layaways ADD COLUMN sale_number TEXT;
      ALTER TABLE layaways ADD COLUMN completed_at TEXT;
      ALTER TABLE layaways ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_layaways_client_ref ON layaways(client_ref) WHERE client_ref IS NOT NULL;

      -- A completed layaway becomes a sale whose payments were taken earlier: those are flagged so
      -- they are never counted as takings on the day the layaway is completed.
      ALTER TABLE payments ADD COLUMN earlier INTEGER NOT NULL DEFAULT 0;

      CREATE TABLE IF NOT EXISTS layaway_payments (
        id INTEGER PRIMARY KEY,
        layaway_id INTEGER NOT NULL REFERENCES layaways(id),
        register_id INTEGER NOT NULL REFERENCES registers(id),
        staff_id INTEGER REFERENCES staff(id),
        staff_name TEXT,
        method TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,
        tendered_cents INTEGER,
        change_cents INTEGER,
        client_ref TEXT,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_layaway_payments_client_ref ON layaway_payments(client_ref) WHERE client_ref IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_layaway_payments_created ON layaway_payments(created_at);

      CREATE TABLE IF NOT EXISTS layaway_cancels (
        id INTEGER PRIMARY KEY,
        layaway_id INTEGER NOT NULL UNIQUE REFERENCES layaways(id),
        register_id INTEGER NOT NULL REFERENCES registers(id),
        staff_name TEXT,
        fee_cents INTEGER NOT NULL,
        refund_cents INTEGER NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS layaway_cancel_payments (
        id INTEGER PRIMARY KEY,
        cancel_id INTEGER NOT NULL REFERENCES layaway_cancels(id),
        method TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
    `
  },
  {
    id: 8,
    name: "008_shifts_and_drawer",
    sql: `
      -- A shift is one count-in / count-out of one register's cash drawer.
      ALTER TABLE shifts ADD COLUMN opened_by TEXT;
      ALTER TABLE shifts ADD COLUMN closed_by TEXT;
      ALTER TABLE shifts ADD COLUMN diff_cents INTEGER;
      ALTER TABLE shifts ADD COLUMN note TEXT;
      ALTER TABLE shifts ADD COLUMN client_ref TEXT;
      -- A register can have only one open drawer. The database itself refuses a second one,
      -- so two clicks at once can never open two.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_shifts_one_open ON shifts(register_id) WHERE closed_at IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_shifts_client_ref ON shifts(client_ref) WHERE client_ref IS NOT NULL;
      ALTER TABLE drawer_events ADD COLUMN staff_name TEXT;
      ALTER TABLE drawer_events ADD COLUMN reason TEXT;
      ALTER TABLE drawer_events ADD COLUMN client_ref TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_drawer_events_client_ref ON drawer_events(client_ref) WHERE client_ref IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_drawer_events_shift ON drawer_events(shift_id);
    `
  },
  {
    id: 9,
    name: "009_receipt_reservations",
    sql: `
      -- Receipt numbers handed to a register ahead of time, so it can keep selling for a short
      -- while if it loses the connection. Each number belongs to one register and is used once.
      CREATE TABLE IF NOT EXISTS receipt_reservations (
        id INTEGER PRIMARY KEY,
        number TEXT NOT NULL UNIQUE,
        register_id INTEGER NOT NULL REFERENCES registers(id),
        reserved_at TEXT NOT NULL,
        used_sale_id INTEGER REFERENCES sales(id),
        used_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_receipt_reservations_free ON receipt_reservations(register_id) WHERE used_sale_id IS NULL;
      ALTER TABLE sales ADD COLUMN offline INTEGER NOT NULL DEFAULT 0;
    `
  },
  {
    id: 10,
    name: "010_stock_control",
    sql: `
      -- Every change to the quantity on hand that is not a sale, return or void: who, when, how much, why.
      CREATE TABLE IF NOT EXISTS stock_movements (
        id INTEGER PRIMARY KEY,
        product_id INTEGER NOT NULL REFERENCES products(id),
        sku TEXT NOT NULL,
        kind TEXT NOT NULL,            -- adjust | receive | count
        qty_change REAL NOT NULL,
        stock_after REAL NOT NULL,
        cost_cents INTEGER,
        reference TEXT,                -- delivery id or count id
        reason TEXT,
        staff_name TEXT,
        register_id INTEGER REFERENCES registers(id),
        client_ref TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_stock_movements_product ON stock_movements(product_id, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_stock_movements_client_ref ON stock_movements(client_ref) WHERE client_ref IS NOT NULL;

      ALTER TABLE receiving ADD COLUMN client_ref TEXT;
      ALTER TABLE receiving ADD COLUMN staff_name TEXT;
      ALTER TABLE receiving ADD COLUMN total_cents INTEGER NOT NULL DEFAULT 0;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_receiving_client_ref ON receiving(client_ref) WHERE client_ref IS NOT NULL;

      ALTER TABLE stock_counts ADD COLUMN client_ref TEXT;
      ALTER TABLE stock_counts ADD COLUMN staff_name TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_stock_counts_client_ref ON stock_counts(client_ref) WHERE client_ref IS NOT NULL;
      -- Only one count can be open in the whole shop at a time. Everyone counts into the same one.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_stock_counts_one_open ON stock_counts(status) WHERE status = 'open';
    `
  },
  {
    id: 11,
    name: "011_accounting",
    sql: `
      -- Supplier bills, imports and other business costs. This is the shop's purchase ledger: it is where
      -- the VAT paid to suppliers (input tax) comes from, so a VAT return can be worked out. Nothing is
      -- deleted: a wrong bill is voided with a reason and entered again.
      CREATE TABLE IF NOT EXISTS purchases (
        id INTEGER PRIMARY KEY,
        number TEXT NOT NULL UNIQUE,          -- R1-B00001: the register's prefix, so numbers never clash
        kind TEXT NOT NULL,                   -- stock | operating | capital | import
        supplier TEXT NOT NULL,
        supplier_key TEXT NOT NULL,           -- lower-case supplier, to spot the same bill entered twice
        supplier_tin TEXT,
        reference TEXT,                       -- the supplier's invoice number, or the customs entry number
        description TEXT,
        category TEXT,
        bill_date TEXT NOT NULL,              -- YYYY-MM-DD, the date on the bill
        ex_cents INTEGER NOT NULL,            -- amount before VAT (for an import: the customs value)
        vat_cents INTEGER NOT NULL DEFAULT 0, -- VAT paid on the bill (for an import: VAT paid at customs)
        total_cents INTEGER NOT NULL,
        have_invoice INTEGER NOT NULL DEFAULT 1, -- the VAT invoice or customs entry is on file
        claimable INTEGER NOT NULL DEFAULT 1,    -- the VAT may be reclaimed (0 = shop is not claiming it)
        claim_note TEXT,
        paid_date TEXT,                       -- YYYY-MM-DD, empty until the bill is paid
        paid_method TEXT,
        status TEXT NOT NULL DEFAULT 'active',-- active | void
        void_reason TEXT,
        voided_by TEXT,
        voided_at TEXT,
        register_id INTEGER REFERENCES registers(id),
        staff_id INTEGER REFERENCES staff(id),
        staff_name TEXT,
        client_ref TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_purchases_client_ref ON purchases(client_ref) WHERE client_ref IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_purchases_supplier_ref ON purchases(supplier_key, lower(reference))
        WHERE reference IS NOT NULL AND reference <> '' AND status = 'active';
      CREATE INDEX IF NOT EXISTS idx_purchases_bill_date ON purchases(bill_date);
      CREATE INDEX IF NOT EXISTS idx_purchases_paid_date ON purchases(paid_date);

      -- Accounting choices (VAT filing frequency and scheme). Kept apart from the shop settings on purpose,
      -- so saving the Settings screen can never overwrite them.
      CREATE TABLE IF NOT EXISTS accounting_prefs (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `
  },
  {
    id: 12,
    name: "012_wiring",
    sql: `
      -- A delivery that was received can create its supplier bill in the same step. These two columns link them.
      ALTER TABLE purchases ADD COLUMN receiving_id TEXT;
      ALTER TABLE receiving ADD COLUMN purchase_number TEXT;
      CREATE INDEX IF NOT EXISTS idx_purchases_receiving ON purchases(receiving_id);

      -- A record that a VAT return was filed (when, reference, amount paid). It does not file anything: it is the
      -- shop's note that it did. One active record per period; a wrong one is voided, never deleted.
      CREATE TABLE IF NOT EXISTS vat_filings (
        id INTEGER PRIMARY KEY,
        period_from TEXT NOT NULL,
        period_to TEXT NOT NULL,
        filed_on TEXT NOT NULL,
        reference TEXT,
        paid_cents INTEGER NOT NULL DEFAULT 0,
        output_vat_cents INTEGER,
        input_vat_cents INTEGER,
        net_cents INTEGER,
        status TEXT NOT NULL DEFAULT 'active',  -- active | void
        void_reason TEXT,
        voided_by TEXT,
        voided_at TEXT,
        register_id INTEGER REFERENCES registers(id),
        staff_id INTEGER REFERENCES staff(id),
        staff_name TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_vat_filings_period ON vat_filings(period_from, period_to) WHERE status = 'active';
    `
  },
  {
    id: 13,
    name: "013_customer_accounts",
    sql: `
      -- Customer charge accounts, store credit and price levels.
      ALTER TABLE customers ADD COLUMN account_enabled INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE customers ADD COLUMN credit_limit_cents INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE customers ADD COLUMN terms_days INTEGER NOT NULL DEFAULT 30;
      ALTER TABLE customers ADD COLUMN price_level TEXT;

      -- The customer ledger. One row per movement; the balance is the sum. A positive amount means the customer
      -- owes the shop more; a negative amount means they owe less. A balance below zero is store credit.
      -- Rows are never edited or deleted: a mistake is corrected by a new row.
      CREATE TABLE IF NOT EXISTS account_entries (
        id INTEGER PRIMARY KEY,
        number TEXT NOT NULL UNIQUE,            -- R1-A00001, from the register's own counter
        customer_id INTEGER NOT NULL REFERENCES customers(id),
        kind TEXT NOT NULL,                     -- charge | payment | return | void | credit | payout | adjust
        amount_cents INTEGER NOT NULL,
        method TEXT,                            -- how a payment or payout moved: Cash, Card, Cheque, Transfer
        sale_number TEXT,
        return_number TEXT,
        reference TEXT,                         -- cheque number, transfer reference
        note TEXT,
        register_id INTEGER REFERENCES registers(id),
        staff_id INTEGER REFERENCES staff(id),
        staff_name TEXT,
        client_ref TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_account_entries_customer ON account_entries(customer_id, id);
      CREATE INDEX IF NOT EXISTS idx_account_entries_sale ON account_entries(sale_number);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_account_entries_client_ref ON account_entries(client_ref) WHERE client_ref IS NOT NULL;
    `
  },
  {
    id: 14,
    name: "014_tax_classes",
    sql: `
      -- Per-item tax classes: "standard", "zero", "exempt", or a class the shop defines in Settings
      -- (for example "reduced"). tax_exempt is kept in step (1 only for "exempt") so older code and
      -- reports that read it keep working.
      ALTER TABLE products ADD COLUMN tax_class TEXT NOT NULL DEFAULT 'standard';
      UPDATE products SET tax_class = 'exempt' WHERE tax_exempt = 1;

      -- What a sale line was charged as, kept on the line so later changes to an item never rewrite history.
      ALTER TABLE sale_lines ADD COLUMN tax_class TEXT NOT NULL DEFAULT 'standard';
      UPDATE sale_lines SET tax_class = 'exempt' WHERE exempt = 1;
      ALTER TABLE return_lines ADD COLUMN tax_class TEXT NOT NULL DEFAULT 'standard';
      UPDATE return_lines SET tax_class = 'exempt' WHERE exempt = 1;
    `
  }
];

function nowIso() {
  return new Date().toISOString();
}

function ensureMigrationsTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      applied_at TEXT NOT NULL
    );
  `);
}

function applyMigrations(db) {
  ensureMigrationsTable(db);
  const applied = new Set(
    db.prepare("SELECT id FROM schema_migrations").all().map((r) => r.id)
  );
  const insert = db.prepare(
    "INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)"
  );
  for (const m of MIGRATIONS) {
    if (applied.has(m.id)) continue;
    db.exec("BEGIN");
    try {
      db.exec(m.sql);
      insert.run(m.id, m.name, nowIso());
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw err;
    }
  }
}

function ensureDefaultRegister(db) {
  const row = db.prepare("SELECT id FROM registers LIMIT 1").get();
  if (row) return;
  const ts = nowIso();
  db.prepare(`
    INSERT INTO registers (code, name, prefix, active, created_at, updated_at)
    VALUES ('R1', 'Register 1', 'R1', 1, ?, ?)
  `).run(ts, ts);
}

function openDatabase(dbPath = process.env.DB_PATH || DEFAULT_DB_PATH) {
  const resolved = path.resolve(dbPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const db = new DatabaseSync(resolved);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  applyMigrations(db);
  ensureDefaultRegister(db);
  return db;
}

function pingDatabase(db) {
  const row = db.prepare("SELECT 1 AS ok").get();
  return row && row.ok === 1;
}

/**
 * Take the next document number for a register and type, e.g. sale -> R1-00042.
 * Counters are per register and per type so two tills cannot issue the same number.
 */
function nextDocumentNumber(db, registerId, docType, letter = "") {
  const reg = db.prepare("SELECT id, prefix FROM registers WHERE id = ?").get(registerId);
  if (!reg) throw new Error("Unknown register");
  const ts = nowIso();
  const existing = db.prepare(
    "SELECT next_number FROM document_counters WHERE register_id = ? AND doc_type = ?"
  ).get(registerId, docType);
  let n;
  if (!existing) {
    db.prepare(`
      INSERT INTO document_counters (register_id, doc_type, next_number, created_at, updated_at)
      VALUES (?, ?, 2, ?, ?)
    `).run(registerId, docType, ts, ts);
    n = 1;
  } else {
    n = existing.next_number;
    db.prepare(`
      UPDATE document_counters
      SET next_number = next_number + 1, updated_at = ?
      WHERE register_id = ? AND doc_type = ?
    `).run(ts, registerId, docType);
  }
  return `${reg.prefix}-${letter}${String(n).padStart(5, "0")}`;
}

/**
 * Which register is this request from? The register sends its name in a header
 * (for example "REG-01"). A known name is used as is. A new, sensible name is
 * added as a new register (up to 20), so a second till just works. Anything
 * else falls back to the first register.
 */
function resolveRegister(db, code) {
  const wanted = String(code || "").trim();
  const find = (c) => db.prepare("SELECT * FROM registers WHERE active = 1 AND (lower(code) = lower(?) OR lower(prefix) = lower(?))").get(c, c);
  if (wanted) {
    const known = find(wanted);
    if (known) return known;
    const total = db.prepare("SELECT COUNT(*) AS c FROM registers").get().c;
    if (/^[A-Za-z0-9-]{1,12}$/.test(wanted) && total < 20) {
      let prefix = wanted.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6) || "R";
      let n = 1;
      while (db.prepare("SELECT 1 FROM registers WHERE prefix = ?").get(prefix)) {
        n += 1;
        prefix = (wanted.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4) || "R") + n;
      }
      const ts = nowIso();
      db.prepare("INSERT INTO registers (code, name, prefix, active, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)")
        .run(wanted, wanted, prefix, ts, ts);
      return find(wanted);
    }
  }
  return db.prepare("SELECT * FROM registers WHERE active = 1 ORDER BY id LIMIT 1").get();
}

function addAudit(db, { staffId, staffName, registerId, action, tableName, recordId, detail }) {
  const ts = nowIso();
  db.prepare(`
    INSERT INTO audit_log (at, staff_id, staff_name, register_id, action, table_name, record_id, detail, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    ts,
    staffId ?? null,
    staffName ?? null,
    registerId ?? null,
    action,
    tableName ?? null,
    recordId == null ? null : String(recordId),
    detail == null ? null : (typeof detail === "string" ? detail : JSON.stringify(detail)),
    ts
  );
}

function listTableNames(db) {
  return db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  ).all().map((r) => r.name);
}

module.exports = {
  DEFAULT_DB_PATH,
  MIGRATIONS,
  openDatabase,
  applyMigrations,
  pingDatabase,
  nextDocumentNumber,
  resolveRegister,
  addAudit,
  listTableNames,
  nowIso
};
