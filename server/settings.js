/**
 * Shop settings: defaults, validation, and load/save.
 *
 * Every shop fills these in on first run. Nothing about one shop or country
 * is hard-coded here. Values are stored as JSON in the settings table,
 * one row per key, so later stages can add keys without a new column.
 */

const DEFAULTS = {
  setupComplete: false,
  shopName: "",
  address: "",
  phone: "",
  receiptFooter: "",
  currencyName: "",
  currencySymbol: "",
  decimalPlaces: 2,
  cashRounding: null,
  taxes: [],
  // Extra tax classes an item can be put in, for example [{ id: "reduced", name: "Reduced rate", rate: 5 }].
  // "standard" (the taxes above), "zero" and "exempt" always exist and are not listed here.
  taxClasses: [],
  pricesIncludeTax: false,
  customerTaxIdLabel: "",
  receiptWidth: "80mm",
  language: "en",
  requireSignIn: false,
  stockPolicy: "block",
  cashierDiscountPct: 10,
  layawayDepositPct: 20,
  layawayTermDays: 60,
  layawayCancelFeePct: 10
};

function nowIso() {
  return new Date().toISOString();
}

function cloneDefaults() {
  return JSON.parse(JSON.stringify(DEFAULTS));
}

function getSettings(db) {
  const out = cloneDefaults();
  const rows = db.prepare("SELECT key, value FROM settings").all();
  for (const row of rows) {
    try {
      out[row.key] = JSON.parse(row.value);
    } catch {
      out[row.key] = row.value;
    }
  }
  return out;
}

function validateSettings(input) {
  const errors = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { errors: ["Settings must be a JSON object."] };
  }
  const next = { ...cloneDefaults(), ...input };

  if (typeof next.shopName !== "string") errors.push("shopName must be text.");
  if (typeof next.address !== "string") errors.push("address must be text.");
  if (typeof next.phone !== "string") errors.push("phone must be text.");
  if (typeof next.receiptFooter !== "string") errors.push("receiptFooter must be text.");
  if (typeof next.currencyName !== "string") errors.push("currencyName must be text.");
  if (typeof next.currencySymbol !== "string") errors.push("currencySymbol must be text.");

  const dp = Number(next.decimalPlaces);
  if (!Number.isInteger(dp) || dp < 0 || dp > 4) {
    errors.push("decimalPlaces must be a whole number from 0 to 4.");
  } else {
    next.decimalPlaces = dp;
  }

  if (next.cashRounding != null) {
    const cr = next.cashRounding;
    if (typeof cr !== "object" || Array.isArray(cr)) {
      errors.push("cashRounding must be empty or an object with incrementCents and mode.");
    } else {
      const inc = Number(cr.incrementCents);
      const mode = cr.mode || "nearest";
      if (!Number.isInteger(inc) || inc < 1) {
        errors.push("cashRounding.incrementCents must be a whole number of cents of 1 or more.");
      }
      if (!["nearest", "up", "down"].includes(mode)) {
        errors.push("cashRounding.mode must be nearest, up, or down.");
      }
      next.cashRounding = { incrementCents: inc, mode };
    }
  }

  if (!Array.isArray(next.taxes)) {
    errors.push("taxes must be a list.");
  } else {
    next.taxes = next.taxes.map((tax, i) => {
      if (!tax || typeof tax !== "object") {
        errors.push(`Tax ${i + 1} is not an object.`);
        return tax;
      }
      const name = String(tax.name || "").trim();
      const rate = Number(tax.rate);
      if (!name) errors.push(`Tax ${i + 1} needs a name.`);
      if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
        errors.push(`Tax ${i + 1} needs a rate from 0 to 100.`);
      }
      return { name, rate };
    });
  }

  // The shop's own tax classes (reduced rates and so on).
  if (!Array.isArray(next.taxClasses)) {
    errors.push("taxClasses must be a list.");
  } else {
    const seen = new Set();
    next.taxClasses = next.taxClasses.map((c, i) => {
      if (!c || typeof c !== "object") {
        errors.push(`Tax class ${i + 1} is not an object.`);
        return c;
      }
      const name = String(c.name || "").trim();
      const rate = Number(c.rate);
      // The id is what items point at. Take it from the name when it is not given.
      const id = String(c.id || name).trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
      if (!name) errors.push(`Tax class ${i + 1} needs a name.`);
      if (!id) errors.push(`Tax class ${i + 1} needs a name made of letters or numbers.`);
      if (["standard", "zero", "exempt"].includes(id)) errors.push(`"${id}" is already a built-in tax class. Pick another name.`);
      if (seen.has(id)) errors.push(`Two tax classes are both called "${id}".`);
      seen.add(id);
      if (!Number.isFinite(rate) || rate < 0 || rate > 100) errors.push(`Tax class "${name || i + 1}" needs a rate from 0 to 100.`);
      return { id, name, rate };
    });
  }

  next.pricesIncludeTax = Boolean(next.pricesIncludeTax);
  if (typeof next.customerTaxIdLabel !== "string") errors.push("customerTaxIdLabel must be text.");
  if (typeof next.receiptWidth !== "string") errors.push("receiptWidth must be text.");
  if (next.language !== "en") errors.push("language must be en (English is the only language so far).");
  next.setupComplete = Boolean(next.setupComplete);
  next.requireSignIn = Boolean(next.requireSignIn);
  // "block": refuse a sale when there is not enough stock on hand. "allow": sell anyway; stock stops at 0.
  if (!["block", "allow"].includes(next.stockPolicy)) next.stockPolicy = "block";
  // The most a cashier may take off a sale without a manager, as a percentage of the sale.
  const pct = Number(next.cashierDiscountPct);
  next.cashierDiscountPct = Number.isFinite(pct) && pct >= 0 && pct <= 100 ? pct : 10;
  // Layaway rules: smallest deposit (% of the total), how long items are held, and the fee kept on cancelling.
  const num = (v, lo, hi, dflt) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : dflt; };
  next.layawayDepositPct = num(next.layawayDepositPct, 0, 99, 20);
  next.layawayTermDays = Math.round(num(next.layawayTermDays, 1, 365, 60));
  next.layawayCancelFeePct = num(next.layawayCancelFeePct, 0, 100, 10);

  if (next.setupComplete) {
    if (!String(next.shopName).trim()) errors.push("Shop name is required to finish setup.");
    if (!String(next.currencyName).trim()) errors.push("Currency name is required to finish setup.");
    if (!String(next.currencySymbol).trim()) errors.push("Currency symbol is required to finish setup.");
    if (!next.taxes.length) errors.push("Add at least one named tax (the rate may be 0).");
  }

  return { errors, value: next };
}

function putSettings(db, input) {
  const { errors, value } = validateSettings(input);
  if (errors.length) return { errors };
  // A tax class that items (or old sale lines) still use cannot be deleted: those items would silently
  // fall back to the standard rate. Switch the items to another class first.
  const keep = new Set(["standard", "zero", "exempt", ...value.taxClasses.map((c) => c.id)]);
  const inUse = db.prepare("SELECT tax_class AS id, COUNT(*) AS n FROM products WHERE active = 1 GROUP BY tax_class").all()
    .filter((r) => !keep.has(r.id));
  if (inUse.length) {
    return { errors: inUse.map((r) => `${r.n} item(s) are still in the tax class "${r.id}". Move them to another class before removing it.`) };
  }
  const ts = nowIso();
  const upsert = db.prepare(`
    INSERT INTO settings (key, value, created_at, updated_at)
    VALUES (:key, :value, :created_at, :updated_at)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);
  const started = !db.isTransaction;
  if (started) db.exec("BEGIN");
  try {
    for (const [key, val] of Object.entries(value)) {
      upsert.run({
        key,
        value: JSON.stringify(val),
        created_at: ts,
        updated_at: ts
      });
    }
    if (started) db.exec("COMMIT");
  } catch (err) {
    if (started) {
      try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    }
    throw err;
  }
  return { errors: [], value: getSettings(db) };
}

/**
 * Map server shop settings onto the existing till's settings object
 * (storeName, addr1, footer, …) so the current receipt code can print them.
 */
function toClientStore(settings) {
  const lines = String(settings.address || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  return {
    storeName: settings.shopName || "",
    legalName: settings.shopName || "",
    addr1: lines[0] || "",
    addr2: lines.slice(1).join(", "),
    phone: settings.phone || "",
    footer: settings.receiptFooter || ""
  };
}

module.exports = {
  DEFAULTS,
  cloneDefaults,
  getSettings,
  validateSettings,
  putSettings,
  toClientStore
};
