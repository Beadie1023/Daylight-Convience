/**
 * The shop's small web server.
 *
 * It sits on the main PC and does two jobs in Stage 1: it hands the existing
 * till screens (HTML, CSS, JavaScript) to any register on the LAN, and it
 * answers a few JSON URLs for health and shop settings. Later stages will
 * add sales through this same door. There are no extra npm packages — only
 * Node's built-in http, fs, path and sqlite modules.
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { openDatabase, pingDatabase } = require("./db");
const { getSettings, putSettings, toClientStore } = require("./settings");
const { brandInitials } = require("./brand");
const catalog = require("./catalog");
const staffApi = require("./staff");
const docs = require("./documents");
const salesApi = require("./sales");
const returnsApi = require("./returns");
const layawayApi = require("./layaway");
const shiftsApi = require("./shifts");
const backupApi = require("./backup");
const stockApi = require("./stock");
const accountingApi = require("./accounting");
const accountsApi = require("./accounts");
const { SessionStore, LoginThrottle, verifyPin, hashPin } = require("./auth");
const { addAudit } = require("./db");
const { listProducts, listCustomers } = catalog;

const VERSION = "0.1.0";
const ROOT = path.resolve(__dirname, "..");
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json"
};

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
    // Registers must always see the latest shared data, never a cached copy.
    "Cache-Control": "no-store"
  });
  res.end(data);
}

function sendCsv(res, filename, body) {
  res.writeHead(200, {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${String(filename).replace(/[^A-Za-z0-9._-]/g, "_")}"`,
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function sendError(res, status, message) {
  json(res, status, { error: message });
}

function safeFilePath(urlPath) {
  let raw = urlPath.split("?")[0].split("#")[0];
  try {
    raw = decodeURIComponent(raw);
  } catch {
    return null;
  }
  raw = raw.replace(/\\/g, "/");
  if (raw.includes("\0")) return null;
  if (!raw.startsWith("/")) raw = "/" + raw;
  const parts = [];
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") return null;
    parts.push(part);
  }
  const resolved = path.resolve(ROOT, ...parts);
  const rootWithSep = ROOT.endsWith(path.sep) ? ROOT : ROOT + path.sep;
  if (resolved !== ROOT && !resolved.startsWith(rootWithSep)) return null;
  return resolved;
}

// Only these files are handed to registers. Everything else (the database,
// server code, demo data, README, rules) stays private to the main PC.
const PUBLIC_FILES = new Set([
  "index.html", "app.js", "styles.css", "setup.css", "icon.png", "icon.ico",
  "inventory-seed.js", "customers-seed.js"
]);

function isPublicPath(filePath) {
  const rel = path.relative(ROOT, filePath).split(path.sep);
  if (rel.length === 1) return PUBLIC_FILES.has(rel[0]);
  return rel[0] === "js" && rel.length === 2;
}

// The two starter-data files hold items and customers. Once the shop requires sign-in
// they must not be handed to anyone who has not signed in, so an empty stub goes out instead.
const SEED_STUBS = {
  "inventory-seed.js": "window.SEED_PRODUCTS = [];\n",
  "customers-seed.js": "window.SEED_CUSTOMERS = [];\n"
};

function serveStatic(req, res, db) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendError(res, 405, "Method not allowed");
    return;
  }
  let filePath = safeFilePath(req.url || "/");
  if (!filePath) {
    sendError(res, 403, "Forbidden");
    return;
  }
  if (filePath === ROOT || (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory())) {
    filePath = path.join(filePath === ROOT ? ROOT : filePath, "index.html");
    if (!safeFilePath("/index.html")) {
      sendError(res, 403, "Forbidden");
      return;
    }
  }
  if (!isPublicPath(filePath)) {
    sendError(res, 404, "Not found");
    return;
  }
  const stub = SEED_STUBS[path.basename(filePath)];
  if (stub && path.dirname(filePath) === ROOT && getSettings(db).requireSignIn) {
    res.writeHead(200, { "Content-Type": MIME[".js"], "Content-Length": Buffer.byteLength(stub), "Cache-Control": "no-store" });
    res.end(stub);
    return;
  }
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      sendError(res, 404, "Not found");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const type = MIME[ext] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": type,
      "Content-Length": st.size
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
  });
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function pathnameOf(req) {
  const u = req.url || "/";
  const q = u.indexOf("?");
  return q === -1 ? u : u.slice(0, q);
}

// Who is making this change (for the audit log). Registers send these headers.
function contextOf(req) {
  const dec = (v) => {
    if (!v) return "";
    try { return decodeURIComponent(String(v)).slice(0, 80); } catch { return ""; }
  };
  return { actor: dec(req.headers["x-actor"]), register: dec(req.headers["x-register"]) };
}

// Read a JSON body. On a bad body this answers 400 itself and returns null.
async function readJson(req, res) {
  let raw;
  try {
    raw = await readBody(req);
  } catch {
    sendError(res, 413, "Request too large");
    return null;
  }
  try {
    return JSON.parse(raw || "{}");
  } catch {
    sendError(res, 400, "Body must be JSON");
    return null;
  }
}

function sendResult(res, result) {
  if (result.ok) {
    json(res, result.status, { value: result.value, ...(result.duplicate ? { duplicate: true } : {}) });
  } else {
    const extra = {};
    ["current", "sku", "onHand", "serverTotal", "expected", "needsCreditOk", "balanceCents", "limitCents"].forEach((k) => { if (result[k] !== undefined) extra[k] = result[k]; });
    json(res, result.status, { error: result.error, ...extra });
  }
}

function bearerToken(req) {
  const m = /^Bearer (.+)$/.exec(String(req.headers.authorization || ""));
  return m ? m[1] : "";
}

function createServer(db, opts = {}) {
  // Sign-in state lives in memory only: restarting the server signs everyone out.
  const sessions = new SessionStore();
  const throttle = new LoginThrottle();

  // Who is asking? If the shop requires sign-in, there must be a valid session
  // (and a manager for manager-only jobs). Otherwise, as before, anyone on the
  // shop network may act, and the name comes from the register. On refusal this
  // answers 401/403 itself and returns null.
  function guard(req, res, role) {
    const settings = getSettings(db);
    const session = sessions.get(bearerToken(req));
    const base = contextOf(req);
    if (settings.requireSignIn) {
      if (!session) {
        json(res, 401, { error: "Please sign in.", code: "auth" });
        return null;
      }
      if (role === "manager" && session.role !== "manager") {
        json(res, 403, { error: "Only a manager can do that." });
        return null;
      }
    }
    return {
      actor: session ? session.name : base.actor,
      register: base.register,
      staffId: session ? session.staffId : null,
      role: session ? session.role : null,
      token: bearerToken(req)
    };
  }

  return http.createServer(async (req, res) => {
    const urlPath = pathnameOf(req);
    // Tell the backup that something may have changed (any successful write), so a fresh copy is saved a moment later.
    if (opts.onChange && urlPath.startsWith("/api/") && req.method !== "GET" && req.method !== "HEAD"
      && urlPath !== "/api/login" && urlPath !== "/api/logout") {
      res.on("finish", () => { if (res.statusCode < 400) { try { opts.onChange(); } catch { /* never break a sale for a backup */ } } });
    }
    try {
      if (urlPath === "/api/health" && req.method === "GET") {
        let dbOk = false;
        try {
          dbOk = pingDatabase(db);
        } catch {
          dbOk = false;
        }
        // items + dataFolder help find the classic "two copies of the POS, items loaded into the other one" mistake
        let items = null, dataFolder = null;
        try { items = db.prepare("SELECT COUNT(*) AS c FROM products").get().c; dataFolder = dataDirOf(db); } catch { /* health must never fail because of this */ }
        json(res, 200, { status: "ok", version: VERSION, dbOk, items, dataFolder });
        return;
      }

      if (urlPath === "/api/settings" && req.method === "GET") {
        const settings = getSettings(db);
        json(res, 200, { settings, store: toClientStore(settings) });
        return;
      }

      if (urlPath === "/api/auth/status" && req.method === "GET") {
        const settings = getSettings(db);
        const session = sessions.get(bearerToken(req));
        json(res, 200, {
          requireSignIn: settings.requireSignIn,
          me: session ? { id: session.staffId, name: session.name, role: session.role } : null
        });
        return;
      }

      if (urlPath === "/api/staff" && req.method === "GET") {
        // Names only (for the sign-in list). PINs never leave the server.
        json(res, 200, { staff: staffApi.listStaff(db) });
        return;
      }

      if (urlPath === "/api/login" && req.method === "POST") {
        const body = await readJson(req, res);
        if (body === null) return;
        const ctx = contextOf(req);
        const key = String(body.staffId);
        const wait = throttle.lockedFor(key);
        if (wait) {
          json(res, 429, { error: `Too many wrong PINs. Try again in ${Math.ceil(wait / 60)} minute(s).` });
          return;
        }
        const row = db.prepare("SELECT * FROM staff WHERE id = ? AND active = 1").get(Number(body.staffId));
        const check = verifyPin(row, body.pin);
        if (!check.ok) {
          const lockedNow = throttle.fail(key);
          addAudit(db, { staffName: row ? row.name : null, action: "login failed", tableName: "staff", recordId: row ? row.id : null, detail: { register: ctx.register } });
          if (lockedNow) {
            addAudit(db, { staffName: row ? row.name : null, action: "login locked", tableName: "staff", recordId: row ? row.id : null, detail: "5 wrong PINs, locked 5 minutes" });
            json(res, 429, { error: "Too many wrong PINs. Locked for 5 minutes." });
          } else {
            json(res, 401, { error: "Wrong PIN." });
          }
          return;
        }
        throttle.reset(key);
        if (check.legacy) {
          // Upgrade a PIN saved by the old till to the stronger scheme.
          const h = hashPin(String(body.pin));
          db.prepare("UPDATE staff SET pin_hash = ?, pin_salt = ? WHERE id = ?").run(h.pin_hash, h.pin_salt, row.id);
        }
        const token = sessions.create(row);
        addAudit(db, { staffName: row.name, action: "login", tableName: "staff", recordId: row.id, detail: { register: ctx.register } });
        json(res, 200, { token, staff: { id: row.id, name: row.name, role: row.role } });
        return;
      }

      if (urlPath === "/api/logout" && req.method === "POST") {
        const session = sessions.get(bearerToken(req));
        if (session) {
          addAudit(db, { staffName: session.name, action: "logout", tableName: "staff", recordId: session.staffId });
          sessions.destroy(bearerToken(req));
        }
        json(res, 200, { ok: true });
        return;
      }

      // Open to every register (and the install scripts): just the shop's name and its short mark, so each PC can make its own
      // desktop icon. It is the same name that is printed on every receipt.
      if (urlPath === "/api/brand" && req.method === "GET") {
        const name = String(getSettings(db).shopName || "").trim();
        json(res, 200, { name, initials: brandInitials(name) });
        return;
      }

      if (urlPath === "/api/settings" && req.method === "PUT") {
        const ctx = guard(req, res, "manager");
        if (!ctx) return;
        const parsed = await readJson(req, res);
        if (parsed === null) return;
        if (parsed && parsed.requireSignIn && !staffApi.hasUsableManager(db)) {
          json(res, 400, { errors: ["Add a manager with a PIN under Staff before requiring sign-in."] });
          return;
        }
        const before = getSettings(db);
        const result = putSettings(db, parsed);
        if (result.errors.length) {
          json(res, 400, { errors: result.errors });
          return;
        }
        const changed = Object.keys(result.value).filter((k) => JSON.stringify(result.value[k]) !== JSON.stringify(before[k]));
        if (changed.length) {
          addAudit(db, { staffName: ctx.actor, action: "settings saved", tableName: "settings", recordId: null, detail: { changed } });
        }
        json(res, 200, { settings: result.value, store: toClientStore(result.value) });
        return;
      }

      if (urlPath === "/api/staff" && req.method === "POST") {
        const ctx = guard(req, res, "manager");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        sendResult(res, staffApi.createStaff(db, body, ctx));
        return;
      }

      const staffMatch = /^\/api\/staff\/(\d+)(\/remove)?$/.exec(urlPath);
      if (staffMatch) {
        const id = Number(staffMatch[1]);
        if (staffMatch[2] && req.method === "POST") {
          const ctx = guard(req, res, "manager");
          if (!ctx) return;
          const result = staffApi.removeStaff(db, id, ctx, { selfId: ctx.staffId });
          if (result.ok) sessions.destroyForStaff(id);
          sendResult(res, result);
          return;
        }
        if (!staffMatch[2] && req.method === "PUT") {
          const ctx = guard(req, res, "manager");
          if (!ctx) return;
          const body = await readJson(req, res);
          if (body === null) return;
          const result = staffApi.updateStaff(db, id, body, ctx);
          // Changed PIN or role: sign that person out everywhere except this request.
          if (result.ok && result.signOut) sessions.destroyForStaff(id, ctx.token);
          if (result.ok) sessions.refreshStaff(id, result.value);
          sendResult(res, result);
          return;
        }
      }

      if (urlPath === "/api/products" && req.method === "GET") {
        if (!guard(req, res, "any")) return;
        json(res, 200, { products: listProducts(db) });
        return;
      }

      if (urlPath === "/api/customers" && req.method === "GET") {
        if (!guard(req, res, "any")) return;
        json(res, 200, { customers: listCustomers(db) });
        return;
      }

      if (urlPath === "/api/products" && req.method === "POST") {
        const ctx = guard(req, res, "manager");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        sendResult(res, catalog.createProduct(db, body, ctx));
        return;
      }

      const productMatch = /^\/api\/products\/([^/]+)(\/remove)?$/.exec(urlPath);
      if (productMatch) {
        const sku = decodeURIComponent(productMatch[1]);
        if (productMatch[2] && req.method === "POST") {
          const ctx = guard(req, res, "manager");
          if (!ctx) return;
          const body = await readJson(req, res);
          if (body === null) return;
          sendResult(res, catalog.deactivateProduct(db, sku, body.version, ctx));
          return;
        }
        if (!productMatch[2] && req.method === "PUT") {
          const ctx = guard(req, res, "manager");
          if (!ctx) return;
          const body = await readJson(req, res);
          if (body === null) return;
          sendResult(res, catalog.updateProduct(db, sku, body.product, body.version, ctx));
          return;
        }
      }

      if (urlPath === "/api/customers" && req.method === "POST") {
        const ctx = guard(req, res, "any");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        sendResult(res, catalog.createCustomer(db, body, ctx));
        return;
      }

      const customerMatch = /^\/api\/customers\/([^/]+)$/.exec(urlPath);
      if (customerMatch && req.method === "PUT") {
        const ctx = guard(req, res, "any");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        sendResult(res, catalog.updateCustomer(db, decodeURIComponent(customerMatch[1]), body.customer, body.version, ctx));
        return;
      }

      if (urlPath === "/api/sales" && req.method === "POST") {
        const ctx = guard(req, res, "any");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        sendResult(res, salesApi.createSale(db, body, ctx));
        return;
      }

      if (urlPath === "/api/receipt-numbers" && req.method === "POST") {
        const ctx = guard(req, res, "any");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        sendResult(res, salesApi.reserveReceipts(db, body.count, ctx));
        return;
      }

      if (urlPath === "/api/sales" && req.method === "GET") {
        if (!guard(req, res, "any")) return;
        const q = new URL(req.url, "http://x").searchParams;
        json(res, 200, { sales: salesApi.listSales(db, { fromDate: q.get("from"), toDate: q.get("to"), limit: q.get("limit") }) });
        return;
      }

      const saleAction = /^\/api\/sales\/([^/]+)\/(return|void)$/.exec(urlPath);
      if (saleAction && req.method === "POST") {
        const ctx = guard(req, res, "manager");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        const receiptNo = decodeURIComponent(saleAction[1]);
        sendResult(res, saleAction[2] === "return"
          ? returnsApi.createReturn(db, receiptNo, body, ctx)
          : returnsApi.voidSale(db, receiptNo, body.reason, ctx));
        return;
      }

      if (urlPath === "/api/layaways" && req.method === "GET") {
        if (!guard(req, res, "any")) return;
        json(res, 200, { layaways: layawayApi.listLayaways(db) });
        return;
      }

      if (urlPath === "/api/layaways" && req.method === "POST") {
        const ctx = guard(req, res, "any");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        sendResult(res, layawayApi.createLayaway(db, body, ctx));
        return;
      }

      const layMatch = /^\/api\/layaways\/([^/]+)\/(payment|complete|cancel|extend)$/.exec(urlPath);
      if (layMatch && req.method === "POST") {
        const action = layMatch[2];
        const ctx = guard(req, res, action === "cancel" || action === "extend" ? "manager" : "any");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        const no = decodeURIComponent(layMatch[1]);
        const result = action === "payment" ? layawayApi.addPayment(db, no, body, ctx)
          : action === "complete" ? layawayApi.completeLayaway(db, no, body, ctx)
          : action === "cancel" ? layawayApi.cancelLayaway(db, no, body, ctx)
          : layawayApi.extendLayaway(db, no, body.days, ctx);
        sendResult(res, result);
        return;
      }

      if (urlPath === "/api/shifts" && req.method === "GET") {
        const ctx = guard(req, res, "any");
        if (!ctx) return;
        const q = new URL(req.url, "http://x").searchParams;
        json(res, 200, { shifts: shiftsApi.listShifts(db, { limit: q.get("limit"), register: ctx.register }) });
        return;
      }

      if (urlPath === "/api/shifts/open" && req.method === "POST") {
        const ctx = guard(req, res, "any");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        sendResult(res, shiftsApi.openShift(db, body, ctx));
        return;
      }

      const shiftMatch = /^\/api\/shifts\/([^/]+)\/(move|no-sale|close)$/.exec(urlPath);
      if (shiftMatch && req.method === "POST") {
        const action = shiftMatch[2];
        const ctx = guard(req, res, action === "no-sale" ? "manager" : "any");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        const id = decodeURIComponent(shiftMatch[1]);
        sendResult(res, action === "move" ? shiftsApi.addMove(db, id, body, ctx)
          : action === "no-sale" ? shiftsApi.noSale(db, id, body.reason, ctx)
          : shiftsApi.closeShift(db, id, body, ctx));
        return;
      }

      if (urlPath === "/api/backups" && req.method === "GET") {
        if (!guard(req, res, "manager")) return;
        json(res, 200, backupStatus(db));
        return;
      }

      if (urlPath === "/api/backups" && req.method === "POST") {
        if (!guard(req, res, "manager")) return;
        const result = backupApi.backupNow(db, { dataDir: dataDirOf(db) });
        lastBackup = result;
        json(res, result.ok ? 201 : 500, result.ok ? { value: result } : { error: `The backup failed: ${result.error}`, value: result });
        return;
      }

      if (urlPath === "/api/stock/adjust" && req.method === "POST") {
        const ctx = guard(req, res, "manager");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        sendResult(res, stockApi.adjust(db, body, ctx));
        return;
      }

      if (urlPath === "/api/receiving" && req.method === "GET") {
        if (!guard(req, res, "any")) return;
        json(res, 200, { receipts: stockApi.listReceipts(db) });
        return;
      }

      if (urlPath === "/api/receiving" && req.method === "POST") {
        const ctx = guard(req, res, "manager");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        sendResult(res, stockApi.receive(db, body, ctx));
        return;
      }

      if (urlPath === "/api/counts" && req.method === "GET") {
        if (!guard(req, res, "any")) return;
        json(res, 200, { counts: stockApi.listCounts(db) });
        return;
      }

      if (urlPath === "/api/counts" && req.method === "POST") {
        const ctx = guard(req, res, "manager");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        sendResult(res, stockApi.startCount(db, body, ctx));
        return;
      }

      const countMatch = /^\/api\/counts\/([^/]+)\/(lines|apply|discard)$/.exec(urlPath);
      if (countMatch && req.method === "POST") {
        const action = countMatch[2];
        const ctx = guard(req, res, action === "lines" ? "any" : "manager");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        const id = decodeURIComponent(countMatch[1]);
        sendResult(res, action === "lines" ? stockApi.countLine(db, id, body, ctx)
          : action === "apply" ? stockApi.applyCount(db, id, body, ctx)
          : stockApi.discardCount(db, id, ctx));
        return;
      }

      if (urlPath === "/api/reports/daily" && req.method === "GET") {
        if (!guard(req, res, "manager")) return;
        const q = new URL(req.url, "http://x").searchParams;
        sendResult(res, salesApi.dailyReport(db, q.get("date"), q.get("register")));
        return;
      }

      // ---- accounting (managers only): purchase ledger, VAT return worksheet, profit ----
      if (urlPath === "/api/purchases" && req.method === "GET") {
        if (!guard(req, res, "manager")) return;
        const q = Object.fromEntries(new URL(req.url, "http://x").searchParams);
        const result = accountingApi.listPurchases(db, q);
        if (result.ok && q.format === "csv") {
          sendCsv(res, "purchases.csv", accountingApi.purchasesCsv(result.value.purchases));
          return;
        }
        sendResult(res, result);
        return;
      }

      if (urlPath === "/api/purchases" && req.method === "POST") {
        const ctx = guard(req, res, "manager");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        sendResult(res, accountingApi.createPurchase(db, body, ctx));
        return;
      }

      const purchaseMatch = /^\/api\/purchases\/([^/]+)\/(pay|void)$/.exec(urlPath);
      if (purchaseMatch && req.method === "POST") {
        const ctx = guard(req, res, "manager");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        const number = decodeURIComponent(purchaseMatch[1]);
        sendResult(res, purchaseMatch[2] === "pay" ? accountingApi.payPurchase(db, number, body, ctx) : accountingApi.voidPurchase(db, number, body, ctx));
        return;
      }

      if (urlPath === "/api/accounting/prefs" && req.method === "GET") {
        if (!guard(req, res, "manager")) return;
        json(res, 200, { value: accountingApi.getPrefs(db) });
        return;
      }

      if (urlPath === "/api/accounting/prefs" && req.method === "PUT") {
        const ctx = guard(req, res, "manager");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        sendResult(res, accountingApi.putPrefs(db, body, ctx));
        return;
      }

      if (urlPath === "/api/accounting/vat-return" && req.method === "GET") {
        if (!guard(req, res, "manager")) return;
        const q = Object.fromEntries(new URL(req.url, "http://x").searchParams);
        const result = accountingApi.vatReturn(db, q);
        if (result.ok && q.format === "csv") {
          sendCsv(res, `vat-return-${result.value.period.from}-to-${result.value.period.to}.csv`, accountingApi.vatReturnCsv(result.value));
          return;
        }
        sendResult(res, result);
        return;
      }

      if (urlPath === "/api/accounting/profit" && req.method === "GET") {
        if (!guard(req, res, "manager")) return;
        const q = Object.fromEntries(new URL(req.url, "http://x").searchParams);
        sendResult(res, accountingApi.profitReport(db, q));
        return;
      }

      // ---- accounting: VAT returns filed, bills owed to suppliers ----
      if (urlPath === "/api/accounting/payables" && req.method === "GET") {
        if (!guard(req, res, "manager")) return;
        const q = Object.fromEntries(new URL(req.url, "http://x").searchParams);
        sendResult(res, accountingApi.payablesReport(db, q));
        return;
      }

      if (urlPath === "/api/accounting/filings" && req.method === "GET") {
        if (!guard(req, res, "manager")) return;
        sendResult(res, accountingApi.listFilings(db));
        return;
      }

      if (urlPath === "/api/accounting/filings" && req.method === "POST") {
        const ctx = guard(req, res, "manager");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        sendResult(res, accountingApi.recordFiling(db, body, ctx));
        return;
      }

      const filingMatch = /^\/api\/accounting\/filings\/(\d+)\/void$/.exec(urlPath);
      if (filingMatch && req.method === "POST") {
        const ctx = guard(req, res, "manager");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        sendResult(res, accountingApi.voidFiling(db, filingMatch[1], body, ctx));
        return;
      }

      // ---- customer accounts: balances, payments, statements, ageing, price levels ----
      if (urlPath === "/api/price-levels" && req.method === "GET") {
        if (!guard(req, res, "any")) return;
        json(res, 200, { levels: accountsApi.getPriceLevels(db) });
        return;
      }

      if (urlPath === "/api/price-levels" && req.method === "PUT") {
        const ctx = guard(req, res, "manager");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        sendResult(res, accountsApi.putPriceLevels(db, body, ctx));
        return;
      }

      if (urlPath === "/api/accounts/aging" && req.method === "GET") {
        if (!guard(req, res, "manager")) return;
        const q = Object.fromEntries(new URL(req.url, "http://x").searchParams);
        sendResult(res, accountsApi.agingReport(db, q));
        return;
      }

      if (urlPath === "/api/accounts/moves" && req.method === "GET") {
        if (!guard(req, res, "any")) return;
        const q = Object.fromEntries(new URL(req.url, "http://x").searchParams);
        sendResult(res, accountsApi.moneyMoves(db, q));
        return;
      }

      const acctMatch = /^\/api\/accounts\/([^/]+)(?:\/(statement|history|payments|payout|adjust|terms))?$/.exec(urlPath);
      if (acctMatch) {
        const id = decodeURIComponent(acctMatch[1]);
        const sub = acctMatch[2] || "";
        const q = Object.fromEntries(new URL(req.url, "http://x").searchParams);
        if (req.method === "GET" && (sub === "" || sub === "statement" || sub === "history")) {
          if (!guard(req, res, "any")) return;
          sendResult(res, sub === "" ? accountsApi.getAccount(db, id, q) : sub === "statement" ? accountsApi.statement(db, id, q) : accountsApi.history(db, id, q));
          return;
        }
        if (req.method === "POST" && sub === "payments") {
          const ctx = guard(req, res, "any");
          if (!ctx) return;
          const body = await readJson(req, res);
          if (body === null) return;
          sendResult(res, accountsApi.receivePayment(db, id, body, ctx));
          return;
        }
        if (req.method === "POST" && (sub === "payout" || sub === "adjust")) {
          const ctx = guard(req, res, "manager");
          if (!ctx) return;
          const body = await readJson(req, res);
          if (body === null) return;
          sendResult(res, sub === "payout" ? accountsApi.payoutCredit(db, id, body, ctx) : accountsApi.adjust(db, id, body, ctx));
          return;
        }
        if (req.method === "PUT" && sub === "terms") {
          const ctx = guard(req, res, "manager");
          if (!ctx) return;
          const body = await readJson(req, res);
          if (body === null) return;
          sendResult(res, accountsApi.saveTerms(db, id, body.terms, body.version, ctx));
          return;
        }
      }

      if (urlPath === "/api/holds" && req.method === "GET") {
        if (!guard(req, res, "any")) return;
        json(res, 200, { holds: docs.listHolds(db) });
        return;
      }

      if (urlPath === "/api/holds" && req.method === "POST") {
        const ctx = guard(req, res, "any");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        sendResult(res, docs.createHold(db, body, ctx));
        return;
      }

      const holdMatch = /^\/api\/holds\/(\d+)\/recall$/.exec(urlPath);
      if (holdMatch && req.method === "POST") {
        const ctx = guard(req, res, "any");
        if (!ctx) return;
        sendResult(res, docs.recallHold(db, holdMatch[1], ctx));
        return;
      }

      if (urlPath === "/api/quotes" && req.method === "GET") {
        if (!guard(req, res, "any")) return;
        json(res, 200, { quotes: docs.listQuotes(db) });
        return;
      }

      if (urlPath === "/api/quotes" && req.method === "POST") {
        const ctx = guard(req, res, "any");
        if (!ctx) return;
        const body = await readJson(req, res);
        if (body === null) return;
        sendResult(res, docs.createQuote(db, body, ctx));
        return;
      }

      const quoteMatch = /^\/api\/quotes\/([^/]+)\/(decline|convert|remove)$/.exec(urlPath);
      if (quoteMatch && req.method === "POST") {
        const action = quoteMatch[2];
        const ctx = guard(req, res, action === "remove" ? "manager" : "any");
        if (!ctx) return;
        const number = decodeURIComponent(quoteMatch[1]);
        if (action === "convert") {
          const body = await readJson(req, res);
          if (body === null) return;
          sendResult(res, docs.convertQuote(db, number, body.receiptNo, ctx));
        } else if (action === "decline") {
          sendResult(res, docs.declineQuote(db, number, ctx));
        } else {
          sendResult(res, docs.removeQuote(db, number, ctx));
        }
        return;
      }

      if (urlPath.startsWith("/api/")) {
        sendError(res, 404, "Not found");
        return;
      }

      serveStatic(req, res, db);
    } catch (err) {
      sendError(res, 500, "Server error");
      console.error(err);
    }
  });
}

// ---- backups -------------------------------------------------------------
let lastBackup = null; // the newest result, from the timer or from "Back up now"
let lastLatest = null; // the newest after-every-change copy (pos-latest.db)

function dataDirOf(db) {
  const file = db.prepare("PRAGMA database_list").all().find((r) => r.name === "main");
  return file && file.file ? path.dirname(file.file) : backupApi.DATA_DIR;
}

function backupStatus(db) {
  const dataDir = dataDirOf(db);
  const cfg = backupApi.readConfig(dataDir);
  const mine = backupApi.listBackups(cfg.dir);
  const second = cfg.secondDir ? backupApi.listBackups(cfg.secondDir) : null;
  const latest = backupApi.latestAt(cfg.dir);
  return {
    dir: cfg.dir, secondDir: cfg.secondDir, keep: cfg.keep, hour: cfg.hour,
    backups: mine.slice(0, 30), secondCount: second ? second.length : null,
    newestAt: mine.length ? mine[0].at : null,
    secondNewestAt: second && second.length ? second[0].at : null,
    moreDirs: cfg.moreDirs,
    copyDirs: cfg.copyDirs,
    latestAt: latest ? latest.toISOString() : null,
    latestProblem: lastLatest && (!lastLatest.ok || lastLatest.places.some((p) => !p.ok)) ? (lastLatest.error || lastLatest.places.filter((p) => !p.ok).map((p) => `${p.dir}: ${p.error}`).join("; ")) : null,
    last: lastBackup
  };
}

function start(options = {}) {
  const db = options.db || openDatabase(options.dbPath);
  const server = createServer(db, { onChange: options.onChange });
  const port = options.port ?? PORT;
  const host = options.host ?? HOST;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({ server, db, port: addr.port, host: addr.address });
    });
  });
}

if (require.main === module) {
  let notifyChange = () => {};
  start({ onChange: () => notifyChange() }).then(({ port, db }) => {
    console.log(`POS server ${VERSION} at http://localhost:${port}`);
    console.log("Other tills on this shop network: http://THIS-PC:" + port);
    // Remember our process number, so a restore can refuse to run while the server is on.
    const dataDir = dataDirOf(db);
    const pidFile = path.join(dataDir, "server.pid");
    try {
      fs.writeFileSync(pidFile, String(process.pid));
      const cleanup = () => { try { fs.unlinkSync(pidFile); } catch { /* already gone */ } };
      process.on("exit", cleanup);
      process.on("SIGINT", () => process.exit(0));
      process.on("SIGTERM", () => process.exit(0));
    } catch (err) { console.error("Could not write server.pid:", err.message); }
    // Daily backups, with a catch-up when the PC was off.
    backupApi.startScheduler(db, { dataDir, onResult: (r) => { lastBackup = r; }, log: (m) => console.log(new Date().toLocaleString() + "  " + m) });
    const cfg = backupApi.readConfig(dataDir);
    console.log(`Backups: ${cfg.dir}${cfg.copyDirs.length ? "  and  " + cfg.copyDirs.join("  and  ") : "  (no second place set: see data/backup.json)"}`);
    const folderCheck = backupApi.checkFolders(cfg);
    if (!folderCheck.ok) console.log("BACKUP SETTINGS PROBLEM: " + folderCheck.error);
    // A fresh copy a moment after every change (pos-latest.db), on top of the dated daily copies.
    const changes = backupApi.startChangeBackup(db, { dataDir, onResult: (r) => { lastLatest = r; }, log: (m) => console.log(new Date().toLocaleString() + "  " + m) });
    notifyChange = changes.notify;
    changes.notify(); // save a first copy a moment after the server starts, so pos-latest.db is never missing or from yesterday
    process.on("exit", () => { try { changes.flush(); } catch { /* ignore */ } });
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { createServer, start, VERSION, ROOT, safeFilePath };
