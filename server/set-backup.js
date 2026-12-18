#!/usr/bin/env node
/**
 * Sets the second backup place (a USB stick, another drive, or a synced OneDrive / Google Drive folder)
 * without editing data/backup.json by hand.
 *
 *   node server/set-backup.js "E:\POS-Backup"            (or double-click deploy\set-backup-folder.bat)
 *   node server/set-backup.js "E:\POS-Backup" "G:\My Drive\POS-Backup"   (a second extra place)
 *
 * The first place becomes secondDir, any more become moreDirs. Other settings in backup.json are kept.
 * The places are checked first (different folders, not inside each other, writable) and nothing is saved if a check fails.
 */
const fs = require("node:fs");
const path = require("node:path");
const backup = require("./backup");

const DB_PATH = process.env.DB_PATH || path.join(backup.DATA_DIR, "pos.db");
const dataDir = path.dirname(DB_PATH);
const places = process.argv.slice(2).map((d) => String(d || "").trim().replace(/^"|"$/g, "")).filter(Boolean);

if (!places.length) {
  console.log("No folder given. Example:  node server/set-backup.js \"E:\\POS-Backup\"");
  process.exit(1);
}
const cfg = { dir: path.join(dataDir, "backups"), copyDirs: [...new Set(places)] };
const folders = backup.checkFolders(cfg);
if (!folders.ok) { console.log("NOT SAVED: " + folders.error); process.exit(1); }
for (const dir of cfg.copyDirs) {
  const probe = path.join(dir, "backup-test.txt");
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(probe, "Backup test " + new Date().toISOString());
    fs.unlinkSync(probe);
  } catch (err) {
    console.log(`NOT SAVED: cannot write to ${dir} (${err.message}). Is the USB drive plugged in?`);
    process.exit(1);
  }
}
const file = path.join(dataDir, "backup.json");
let current = {};
try { current = JSON.parse(fs.readFileSync(file, "utf8")) || {}; } catch { /* none yet */ }
current.secondDir = cfg.copyDirs[0];
if (cfg.copyDirs.length > 1) current.moreDirs = cfg.copyDirs.slice(1); else delete current.moreDirs;
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(file, JSON.stringify(current, null, 2) + "\n");
console.log("");
console.log("Saved. Backups now go to this PC and to:");
for (const d of cfg.copyDirs) console.log("   " + d);
console.log("Restart the POS server (or the PC) once so it uses the new place.");
