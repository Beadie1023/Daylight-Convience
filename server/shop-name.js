#!/usr/bin/env node
/**
 * Shows or sets the shop name in the shop database, keeping every other setting as it is.
 *
 *   node server/shop-name.js                 prints {"name":"...","initials":"..."}
 *   node server/shop-name.js "KTAR Hardware" saves the name, then prints the same
 *
 * Used by INSTALL-STORE.bat so the store is named while it is installed (and so the desktop icon can match it).
 * Safe while the server is running.
 */
const { openDatabase } = require("./db");
const { getSettings, putSettings } = require("./settings");
const { brandInitials } = require("./brand");

const DB_PATH = process.env.DB_PATH || undefined;
const db = openDatabase(DB_PATH);
try {
  const wanted = process.argv.slice(2).join(" ").trim();
  if (wanted) {
    const result = putSettings(db, { ...getSettings(db), shopName: wanted });
    if (result.errors && result.errors.length) {
      console.error(result.errors.join(" "));
      process.exitCode = 1;
    }
  }
  const name = String(getSettings(db).shopName || "").trim();
  console.log(JSON.stringify({ name, initials: brandInitials(name) }));
} finally {
  db.close();
}
