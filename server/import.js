/**
 * Load a backup JSON file exported by the current till into SQLite.
 *
 * The old app stores dollars. This command turns them into integer cents
 * and writes products, customers, sales and the rest in one database
 * transaction. If the file is bad or a row cannot be imported, nothing is
 * kept. Counts and an error list print to the console so a shop owner can
 * see what happened.
 *
 * Usage: node server/import.js backup.json
 */

const fs = require("node:fs");
const path = require("node:path");
const { openDatabase, nowIso, addAudit, nextDocumentNumber } = require("./db");
const { dollarsToCents } = require("./money");
const { putSettings, DEFAULTS } = require("./settings");
const tax = require("./tax");
const { splitRefund } = require("./returns");

function loadBackup(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("That file is not valid JSON.");
  }
  if (!data || typeof data !== "object" || !Array.isArray(data.products)) {
    throw new Error("That file is not a POS backup (missing products list).");
  }
  return data;
}

function centsOf(value, errors, label) {
  try {
    return dollarsToCents(value);
  } catch (err) {
    errors.push(`${label}: ${err.message}`);
    return null;
  }
}

function importBackup(db, data) {
  const errors = [];
  const counts = {
    products: 0,
    customers: 0,
    sales: 0,
    sale_lines: 0,
    payments: 0,
    returns: 0,
    holds: 0,
    quotes: 0,
    layaways: 0,
    shifts: 0,
    drawer_events: 0,
    receiving: 0,
    stock_counts: 0,
    bills: 0,
    vat_filings: 0,
    staff: 0,
    settings: 0,
    audit_log: 0
  };
  const ts = nowIso();
  const register = db.prepare("SELECT id, code FROM registers ORDER BY id LIMIT 1").get();
  const registerId = register ? register.id : null;

  db.exec("BEGIN");
  try {
    const insertProduct = db.prepare(`
      INSERT INTO products (
        sku, barcode, alt, name, description, category, stock,
        cost_cents, price_cents, unit, no_track, tax_exempt, tax_class, tax_code,
        active, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `);
    const insertCustomer = db.prepare(`
      INSERT INTO customers (
        external_id, name, phone, tax_id, notes, email, address, active, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `);
    const insertStaff = db.prepare(`
      INSERT INTO staff (name, role, pin_hash, pin_salt, active, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, ?, ?)
    `);
    const insertSale = db.prepare(`
      INSERT INTO sales (
        number, register_id, staff_id, staff_name, customer_id, customer_ref, customer_name, customer_tax_id,
        subtotal_cents, tax_cents, discount_cents, total_cents, tender, voided, at, payload, held_name, quote_number,
        void_reason, voided_by, voided_at, void_register, created_at, updated_at
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertLine = db.prepare(`
      INSERT INTO sale_lines (
        sale_id, product_id, sku, name, qty, unit_price_cents, line_total_cents,
        tax_cents, discount_cents, exempt, tax_class, cost_cents, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
    `);
    const insertPay = db.prepare(`
      INSERT INTO payments (number, sale_id, register_id, staff_id, method, amount_cents, tendered_cents, change_cents, earlier, created_at)
      VALUES (NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
    `);
    const insertReturnRow = db.prepare(`
      INSERT INTO returns (number, sale_id, register_id, staff_id, staff_name, reason, total_cents, ex_vat_cents, vat_cents, payload, created_at, updated_at)
      VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertReturnLine = db.prepare("INSERT INTO return_lines (return_id, sale_line_id, sku, name, qty, unit_price_cents, exempt, tax_class, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const insertReturnPay = db.prepare("INSERT INTO return_payments (return_id, method, amount_cents, created_at) VALUES (?, ?, ?, ?)");
    const customerByExt = db.prepare("SELECT id FROM customers WHERE external_id = ?");
    const registerCode = register ? register.code : "R1";
    const insertHold = db.prepare(`
      INSERT INTO holds (number, name, register_id, staff_id, payload, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const insertQuote = db.prepare(`
      INSERT INTO quotes (number, register_id, staff_name, customer_ref, who, phone, tax_id, notes, valid_until, status, receipt_no,
        subtotal_cents, vat_cents, discount_cents, total_cents, payload, version, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `);
    const insertLayaway = db.prepare(`
      INSERT INTO layaways (
        number, register_id, staff_id, staff_name, customer_id, status, total_cents, paid_cents,
        payload, due, sale_number, completed_at, version, created_at, updated_at
      ) VALUES (?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `);
    const insertLayPay = db.prepare(`
      INSERT INTO layaway_payments (layaway_id, register_id, staff_name, method, amount_cents, tendered_cents, change_cents, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertShift = db.prepare(`
      INSERT INTO shifts (
        register_id, staff_id, opened_at, closed_at, open_cents, close_cents, expected_cents,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertCount = db.prepare(`
      INSERT INTO stock_counts (register_id, staff_id, name, status, payload, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const insertReturn = db.prepare(`
      INSERT INTO returns (number, sale_id, register_id, staff_id, total_cents, payload, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const skuToId = new Map();
    // Custom tax classes the backup defines (reduced rates and so on), so items can point at them.
    const definedClasses = new Set(((data.settings && data.settings.taxClasses) || [])
      .map((c) => String((c && (c.id || c.name)) || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24))
      .filter(Boolean));

    (data.products || []).forEach((p, i) => {
      const label = `products[${i}]`;
      const sku = String(p?.sku ?? "").trim();
      const name = String(p?.name ?? "").trim();
      if (!sku) { errors.push(`${label}: missing SKU`); return; }
      if (!name) { errors.push(`${label}: missing name`); return; }
      const cost = centsOf(p.cost, errors, `${label} cost`);
      const price = centsOf(p.price, errors, `${label} price`);
      if (cost === null || price === null) return;
      // taxClass wins; a backup that only has `exempt` means the "exempt" class.
      const itemClass = String(p.taxClass || "").trim() || (p.exempt ? "exempt" : "standard");
      if (!["standard", "zero", "exempt"].includes(itemClass) && !definedClasses.has(itemClass)) {
        errors.push(`${label} (${sku}): tax class "${itemClass}" is not listed in settings.taxClasses`);
        return;
      }
      try {
        const info = insertProduct.run(
          sku,
          p.barcode == null ? "" : String(p.barcode),
          p.alt == null ? "" : String(p.alt),
          name,
          p.desc == null ? "" : String(p.desc),
          p.category == null ? "" : String(p.category),
          Number(p.stock) || 0,
          cost,
          price,
          p.unit == null ? "" : String(p.unit),
          p.noTrack ? 1 : 0,
          itemClass === "exempt" ? 1 : 0,
          itemClass,
          p.taxCode == null ? "" : String(p.taxCode),
          ts,
          ts
        );
        skuToId.set(sku, Number(info.lastInsertRowid));
        counts.products += 1;
      } catch (err) {
        errors.push(`${label} (${sku}): ${err.message}`);
      }
    });

    (data.customers || []).forEach((c, i) => {
      const label = `customers[${i}]`;
      const name = String(c?.name ?? "").trim();
      if (!name) { errors.push(`${label}: missing name`); return; }
      try {
        insertCustomer.run(
          c.id == null ? null : String(c.id),
          name,
          c.phone == null ? "" : String(c.phone),
          c.bin == null ? (c.taxId == null ? "" : String(c.taxId)) : String(c.bin),
          c.notes == null ? "" : String(c.notes),
          c.email == null ? "" : String(c.email),
          c.address == null ? "" : String(c.address),
          ts,
          ts
        );
        counts.customers += 1;
      } catch (err) {
        errors.push(`${label}: ${err.message}`);
      }
    });

    (data.users || []).forEach((u, i) => {
      const label = `users[${i}]`;
      const name = String(u?.name ?? "").trim();
      if (!name) { errors.push(`${label}: missing name`); return; }
      try {
        insertStaff.run(
          name,
          u.role == null ? "cashier" : String(u.role),
          u.hash == null ? null : String(u.hash),
          u.salt == null ? null : String(u.salt),
          ts,
          ts
        );
        counts.staff += 1;
      } catch (err) {
        errors.push(`${label}: ${err.message}`);
      }
    });

    if (data.settings && typeof data.settings === "object") {
      const mapped = {
        ...DEFAULTS,
        shopName: data.settings.shopName || data.settings.storeName || "",
        address: [data.settings.addr1, data.settings.addr2].filter(Boolean).join("\n"),
        phone: data.settings.phone || "",
        receiptFooter: data.settings.footer || data.settings.receiptFooter || "",
        currencyName: data.settings.currencyName || "",
        currencySymbol: data.settings.currencySymbol || "",
        decimalPlaces: data.settings.decimalPlaces ?? 2,
        cashRounding: data.settings.cashRounding ?? null,
        taxes: Array.isArray(data.settings.taxes) ? data.settings.taxes : [],
        taxClasses: Array.isArray(data.settings.taxClasses) ? data.settings.taxClasses : [],
        pricesIncludeTax: Boolean(data.settings.pricesIncludeTax),
        customerTaxIdLabel: data.settings.customerTaxIdLabel || "",
        receiptWidth: data.settings.receiptWidth || "80mm",
        language: data.settings.language || "en",
        setupComplete: Boolean(data.settings.setupComplete)
      };
      if (!mapped.taxes.length && data.settings.vatPct != null) {
        mapped.taxes = [{ name: "Tax", rate: Number(data.settings.vatPct) || 0 }];
      }
      const saved = putSettings(db, mapped);
      if (saved.errors.length) {
        saved.errors.forEach((e) => errors.push(`settings: ${e}`));
      } else {
        counts.settings = Object.keys(saved.value).length;
      }
    }

    // Old tills sometimes saved a sale without a payments list: it was one payment of the whole total.
    const paymentsOfOld = (sale) => (Array.isArray(sale.payments) && sale.payments.length
      ? sale.payments
      : [{ method: sale.tender === "Cash" ? "Cash" : "Card", amount: sale.total }]);

    (data.sales || []).forEach((s, i) => {
      const label = `sales[${i}]`;
      const number = String(s?.receiptNo || s?.number || "").trim();
      if (!number) { errors.push(`${label}: missing receipt number`); return; }
      const sub = centsOf(s.subtotal, errors, `${label} subtotal`);
      const taxC = centsOf(s.vat ?? s.tax, errors, `${label} tax`);
      const disc = centsOf(s.discount, errors, `${label} discount`);
      const total = centsOf(s.total, errors, `${label} total`);
      if ([sub, taxC, disc, total].some((n) => n === null)) return;
      try {
        const payload = { ...s, receiptNo: number, register: registerCode, payments: paymentsOfOld(s) };
        ["returns", "voided", "voidReason", "voidedBy", "voidedAt", "stock", "updated"].forEach((k) => delete payload[k]);
        const cust = s.customerId ? customerByExt.get(String(s.customerId)) : null;
        const info = insertSale.run(
          number, registerId,
          s.cashier == null ? "" : String(s.cashier),
          cust ? cust.id : null,
          s.customerId == null ? "c1" : String(s.customerId),
          s.customerName == null ? "" : String(s.customerName),
          s.bin == null ? "" : String(s.bin),
          sub, taxC, disc, total,
          s.tender == null ? "" : String(s.tender),
          s.voided ? 1 : 0,
          s.at || ts,
          JSON.stringify(payload),
          s.heldName == null ? "" : String(s.heldName),
          s.quoteNo == null ? null : String(s.quoteNo),
          s.voided ? String(s.voidReason || "") : null,
          s.voided ? String(s.voidedBy || "") : null,
          s.voided ? (s.voidedAt || s.at || ts) : null,
          s.voided ? registerCode : null,
          ts, ts
        );
        const saleId = Number(info.lastInsertRowid);
        counts.sales += 1;
        const lineIds = new Map();
        (s.items || []).forEach((line, li) => {
          const price = centsOf(line.price, errors, `${label} items[${li}] price`);
          if (price === null) return;
          const a = tax.lineAmounts({ price: line.price, qty: line.qty, exempt: line.exempt }, tax.LEGACY_CONFIG);
          const lineCls = tax.lineClass(line);
          const lineInfo = insertLine.run(
            saleId,
            skuToId.get(line.sku) || null,
            line.sku == null ? "" : String(line.sku),
            line.name == null ? "" : String(line.name),
            Number(line.qty) || 0,
            price,
            tax.toCents(a.exVat),
            tax.toCents(a.vat),
            line.exempt ? 1 : 0,
            lineCls,
            line.cost == null ? null : tax.toCents(line.cost),
            ts
          );
          if (!lineIds.has(line.sku)) lineIds.set(line.sku, Number(lineInfo.lastInsertRowid));
          counts.sale_lines += 1;
        });
        payload.payments.forEach((pay, pi) => {
          const amt = centsOf(pay.amount, errors, `${label} payments[${pi}]`);
          if (amt === null) return;
          insertPay.run(
            saleId, registerId, String(pay.method || "Unknown"), amt,
            pay.tendered === undefined ? null : tax.toCents(pay.tendered),
            pay.change === undefined ? null : tax.toCents(pay.change),
            pay.earlier ? 1 : 0,
            pay.at || s.at || ts
          );
          counts.payments += 1;
        });
        // Returns: kept as returns, with the refund and how it was paid, so more can be returned correctly.
        (s.returns || []).forEach((r, ri) => {
          const rNumber = String(r.id || `${number}-R${ri + 1}`);
          const refund = tax.r2(r.refund);
          const pay = Array.isArray(r.pay) && r.pay.length ? r.pay : splitRefund(payload.payments, refund);
          const rPayload = {
            id: rNumber, at: r.at || ts, by: r.by || "", reason: r.reason || "",
            lines: (r.lines || []).map((l) => ({ sku: l.sku, name: l.name, price: l.price, qty: l.qty, exempt: Boolean(l.exempt) })),
            exVat: tax.r2(r.exVat), vat: tax.r2(r.vat), refund, pay, register: registerCode, receiptNo: number
          };
          const rInfo = insertReturnRow.run(rNumber, saleId, registerId, rPayload.by, rPayload.reason, tax.toCents(refund),
            tax.toCents(rPayload.exVat), tax.toCents(rPayload.vat), JSON.stringify(rPayload), rPayload.at, ts);
          const rid = Number(rInfo.lastInsertRowid);
          rPayload.lines.forEach((l) => insertReturnLine.run(rid, lineIds.get(l.sku) || null, l.sku, l.name, Number(l.qty) || 0, tax.toCents(l.price || 0), l.exempt ? 1 : 0, tax.lineClass(l), rPayload.at));
          pay.forEach((p) => insertReturnPay.run(rid, p.method, tax.toCents(p.amount), rPayload.at));
          counts.returns += 1;
        });
      } catch (err) {
        errors.push(`${label}: ${err.message}`);
      }
    });

    (data.holds || []).forEach((h, i) => {
      const label = `holds[${i}]`;
      try {
        insertHold.run(
          String(h.id || h.number || `H-${i + 1}`),
          h.name == null ? "" : String(h.name),
          registerId,
          null,
          JSON.stringify(h),
          ts,
          ts
        );
        counts.holds += 1;
      } catch (err) {
        errors.push(`${label}: ${err.message}`);
      }
    });

    (data.quotes || []).forEach((q, i) => {
      const label = `quotes[${i}]`;
      try {
        const number = String(q.no || "").trim();
        if (!number) throw new Error("missing quote number");
        const status = ["open", "declined", "converted"].includes(q.status) ? q.status : "open";
        insertQuote.run(
          number,
          registerId,
          q.by == null ? "" : String(q.by),
          q.customerId == null ? "c1" : String(q.customerId),
          q.who == null ? "" : String(q.who),
          q.phone == null ? "" : String(q.phone),
          q.bin == null ? "" : String(q.bin),
          q.notes == null ? "" : String(q.notes),
          String(q.validUntil || "").slice(0, 20) || "1970-01-01",
          status,
          q.receiptNo == null ? null : String(q.receiptNo),
          dollarsToCents(q.subtotal || 0),
          dollarsToCents(q.vat || 0),
          dollarsToCents(q.discount || 0),
          dollarsToCents(q.total || 0),
          JSON.stringify({ items: q.items || [], store: q.store || null }),
          q.at ? String(q.at) : ts,
          ts
        );
        counts.quotes += 1;
      } catch (err) {
        errors.push(`${label}: ${err.message}`);
      }
    });

    (data.layaways || []).forEach((l, i) => {
      const label = `layaways[${i}]`;
      const total = centsOf(l.total, errors, `${label} total`);
      const payments = Array.isArray(l.payments) ? l.payments : [];
      const paid = centsOf(payments.reduce((a, p) => a + (Number(p.amount) || 0), 0), errors, `${label} paid`);
      if (total === null || paid === null) return;
      try {
        const payload = { ...l };
        ["payments", "cancel", "status", "due", "saleReceipt", "completedAt", "no"].forEach((k) => delete payload[k]);
        payload.register = registerCode;
        const status = ["open", "completed", "cancelled"].includes(l.status) ? l.status : "open";
        const number = String(l.no || l.number || `L-${i + 1}`);
        const info = insertLayaway.run(
          number, registerId, l.by == null ? "" : String(l.by), status, total, paid, JSON.stringify(payload),
          l.due ? String(l.due) : null, l.saleReceipt ? String(l.saleReceipt) : null, l.completedAt ? String(l.completedAt) : null,
          l.at || ts, ts
        );
        const lid = Number(info.lastInsertRowid);
        payments.forEach((p, pi) => {
          const amt = centsOf(p.amount, errors, `${label} payments[${pi}]`);
          if (amt === null) return;
          insertLayPay.run(lid, registerId, p.by == null ? "" : String(p.by), String(p.method || "Cash"), amt,
            p.tendered === undefined ? null : tax.toCents(p.tendered), p.change === undefined ? null : tax.toCents(p.change), p.at || l.at || ts);
        });
        if (l.cancel) {
          const fee = tax.toCents(l.cancel.fee || 0);
          const refund = tax.toCents(l.cancel.refund || 0);
          const cInfo = db.prepare("INSERT INTO layaway_cancels (layaway_id, register_id, staff_name, fee_cents, refund_cents, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
            .run(lid, registerId, String(l.cancel.by || ""), fee, refund, String(l.cancel.reason || ""), l.cancel.at || ts);
          const pay = Array.isArray(l.cancel.pay) && l.cancel.pay.length ? l.cancel.pay
            : (refund > 0 ? splitRefund(payments.map((p) => ({ method: p.method, amount: Number(p.amount) || 0 })), tax.toDollars(refund)) : []);
          pay.forEach((p) => db.prepare("INSERT INTO layaway_cancel_payments (cancel_id, method, amount_cents, created_at) VALUES (?, ?, ?, ?)")
            .run(Number(cInfo.lastInsertRowid), p.method, tax.toCents(p.amount), l.cancel.at || ts));
        }
        counts.layaways += 1;
      } catch (err) {
        errors.push(`${label}: ${err.message}`);
      }
    });

    (data.shifts || []).forEach((sh, i) => {
      const label = `shifts[${i}]`;
      try {
        insertShift.run(
          registerId,
          null,
          sh.openedAt || sh.opened_at || ts,
          sh.closedAt || sh.closed_at || null,
          centsOf(sh.openAmount ?? sh.open_cents ?? 0, errors, `${label} open`) || 0,
          sh.closeAmount == null && sh.close_cents == null ? null : centsOf(sh.closeAmount ?? sh.close_cents, errors, `${label} close`),
          sh.expected == null && sh.expected_cents == null ? null : centsOf(sh.expected ?? sh.expected_cents, errors, `${label} expected`),
          ts,
          ts
        );
        counts.shifts += 1;
      } catch (err) {
        errors.push(`${label}: ${err.message}`);
      }
    });

    (data.counts || []).forEach((c, i) => {
      const label = `counts[${i}]`;
      try {
        insertCount.run(
          registerId,
          null,
          c.name == null ? "" : String(c.name),
          c.status == null ? "" : String(c.status),
          JSON.stringify(c),
          ts,
          ts
        );
        counts.stock_counts += 1;
      } catch (err) {
        errors.push(`${label}: ${err.message}`);
      }
    });

    // Supplier bills and "VAT return filed" notes kept by the single-computer till's Accounting tab.
    // Its categories become the purchase ledger's kinds: stock stays stock, long-lasting equipment is capital, the rest operating.
    const OLD_STOCK_CATS = new Set(["Stock for resale", "Customs duty & freight on stock"]);
    const OLD_CAPITAL_CATS = new Set(["Equipment & vehicles (long-lasting)"]);
    const ymd = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);
    const seenRefs = new Set(db.prepare("SELECT supplier_key, lower(reference) AS r FROM purchases WHERE status = 'active' AND reference <> ''").all().map((r) => `${r.supplier_key}|${r.r}`));
    (Array.isArray(data.bills) ? data.bills : []).forEach((b, i) => {
      const label = `bills[${i}]`;
      try {
        const date = ymd(b.date);
        const supplier = String(b.supplier || "").trim();
        if (!date || !supplier) throw new Error("a bill needs a date and a supplier");
        const exC = centsOf(b.ex ?? 0, errors, `${label} ex`);
        const vatC = centsOf(b.vat ?? 0, errors, `${label} vat`);
        if (exC === null || vatC === null) return;
        const kind = OLD_STOCK_CATS.has(b.cat) ? "stock" : OLD_CAPITAL_CATS.has(b.cat) ? "capital" : "operating";
        const key = supplier.toLowerCase();
        let ref = String(b.ref || "").trim();
        if (ref && seenRefs.has(`${key}|${ref.toLowerCase()}`)) ref = `${ref} (copy ${i + 1})`;
        if (ref) seenRefs.add(`${key}|${ref.toLowerCase()}`);
        const number = nextDocumentNumber(db, registerId, "purchase", "B");
        // The old tab's "I have the supplier's VAT invoice" box is what let the VAT be claimed.
        const haveInvoice = vatC > 0 ? (b.claim ? 1 : 0) : 1;
        db.prepare(`
          INSERT INTO purchases (number, kind, supplier, supplier_key, reference, description, category, bill_date, ex_cents, vat_cents, total_cents,
            have_invoice, claimable, paid_date, paid_method, status, register_id, staff_name, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, 'active', ?, ?, ?, ?)
        `).run(number, kind, supplier, key, ref || null, String(b.notes || "").slice(0, 300) || null, String(b.cat || "").slice(0, 60) || null,
          date, exC, vatC, exC + vatC, haveInvoice, ymd(b.paidOn), registerId, String(b.by || "").slice(0, 80) || null, ts, ts);
        counts.bills += 1;
      } catch (err) {
        errors.push(`${label}: ${err.message}`);
      }
    });
    const seenPeriods = new Set();
    (Array.isArray(data.vatFilings) ? data.vatFilings : []).forEach((f, i) => {
      const label = `vatFilings[${i}]`;
      try {
        const from = ymd(f.from), to = ymd(f.to), filedOn = ymd(f.filedOn);
        if (!from || !to || !filedOn) throw new Error("a filing needs its period and the date it was filed");
        if (seenPeriods.has(`${from}|${to}`)) return;
        seenPeriods.add(`${from}|${to}`);
        const paid = centsOf(f.paid ?? 0, errors, `${label} paid`);
        const out = centsOf(f.out ?? 0, errors, `${label} out`);
        const inp = centsOf(f.inp ?? 0, errors, `${label} in`);
        const net = centsOf(f.net ?? 0, errors, `${label} net`);
        if ([paid, out, inp, net].includes(null)) return;
        db.prepare(`
          INSERT INTO vat_filings (period_from, period_to, filed_on, reference, paid_cents, output_vat_cents, input_vat_cents, net_cents, status, register_id, staff_name, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
        `).run(from, to, filedOn, String(f.ref || "").slice(0, 80) || null, paid, out, inp, net, registerId, String(f.by || "").slice(0, 80) || null, ts, ts);
        counts.vat_filings += 1;
      } catch (err) {
        errors.push(`${label}: ${err.message}`);
      }
    });

    if (data.receipts && Array.isArray(data.receipts) && data.receipts.length) {
      // Old "receipts" list is a local print log, not stock. Keep it in audit only.
      counts.audit_log += 0;
    }

    if (errors.length) {
      db.exec("ROLLBACK");
      return { ok: false, counts: zeroCounts(counts), errors };
    }

    addAudit(db, {
      action: "backup imported",
      tableName: "products",
      detail: { products: counts.products, customers: counts.customers }
    });
    counts.audit_log += 1;
    db.exec("COMMIT");
    return { ok: true, counts, errors };
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    errors.push(err.message);
    return { ok: false, counts: zeroCounts(counts), errors };
  }
}

function zeroCounts(counts) {
  const z = {};
  for (const k of Object.keys(counts)) z[k] = 0;
  return z;
}

function printReport(result) {
  console.log(result.ok ? "Import finished." : "Import failed. Nothing was saved.");
  console.log("Counts:");
  for (const [k, v] of Object.entries(result.counts)) {
    console.log(`  ${k}: ${v}`);
  }
  if (result.errors.length) {
    console.log("Errors:");
    result.errors.forEach((e) => console.log(`  - ${e}`));
  } else {
    console.log("Errors: none");
  }
}

function main(argv = process.argv.slice(2)) {
  const fileArg = argv.find((a) => !a.startsWith("--"));
  if (!fileArg) {
    console.error("Usage: node server/import.js backup.json");
    process.exit(1);
  }
  const dbFlag = argv.indexOf("--db");
  const dbPath = dbFlag >= 0 ? argv[dbFlag + 1] : process.env.DB_PATH;
  const filePath = path.resolve(fileArg);
  if (!fs.existsSync(filePath)) {
    console.error("File not found: " + filePath);
    process.exit(1);
  }
  let data;
  try {
    data = loadBackup(filePath);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  const db = openDatabase(dbPath);
  const result = importBackup(db, data);
  printReport(result);
  db.close();
  process.exit(result.ok ? 0 : 1);
}

if (require.main === module) {
  main();
}

module.exports = { loadBackup, importBackup, main };
