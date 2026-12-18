/**
 * Shared bits for tests: a throwaway database file and a running server.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openDatabase } = require("../db");
const { start } = require("../index");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pos-test-"));
}

function tempDbPath() {
  return path.join(tempDir(), "pos.db");
}

function parseSeedArray(filePath) {
  const text = fs.readFileSync(filePath, "utf8");
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end < 0) throw new Error("No JSON array in " + filePath);
  return JSON.parse(text.slice(start, end + 1));
}

function fakeHardwareBackup() {
  const root = path.join(__dirname, "..", "..");
  return {
    products: parseSeedArray(path.join(root, "inventory-seed.js")),
    customers: parseSeedArray(path.join(root, "customers-seed.js")),
    sales: [],
    holds: [],
    users: [],
    settings: {
      shopName: "Demo Hardware Store",
      storeName: "Demo Hardware Store",
      addr1: "1 Example Road",
      addr2: "Sample City",
      phone: "555-0000",
      footer: "Thank you",
      currencyName: "dollars",
      currencySymbol: "$",
      decimalPlaces: 2,
      taxes: [{ name: "VAT", rate: 10 }],
      pricesIncludeTax: false,
      customerTaxIdLabel: "Tax ID",
      receiptWidth: "80mm",
      language: "en",
      setupComplete: true
    }
  };
}

async function withServer(fn) {
  const dbPath = tempDbPath();
  const db = openDatabase(dbPath);
  const { server, port } = await start({ db, host: "127.0.0.1", port: 0 });
  const base = `http://127.0.0.1:${port}`;
  try {
    await fn({ db, base, dbPath });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
}

module.exports = { tempDir, tempDbPath, parseSeedArray, fakeHardwareBackup, withServer };
