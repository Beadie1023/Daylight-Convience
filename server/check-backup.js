#!/usr/bin/env node
/**
 * Checks the backup places set in data/backup.json, the same way the shop would find out the hard way.
 *
 *   node server/check-backup.js       (or double-click deploy\\test-backup.bat)
 *
 * It checks the places are different folders, then writes and removes a small test file in each one.
 * Nothing in the shop's data is touched.
 */
const fs = require("node:fs");
const path = require("node:path");
const backup = require("./backup");

const DB_PATH = process.env.DB_PATH || path.join(backup.DATA_DIR, "pos.db");
const cfg = backup.readConfig(path.dirname(DB_PATH));

console.log("");
if (!cfg.copyDirs.length) {
  console.log("NO SECOND PLACE SET. Backups only exist on this PC, so one dead disk loses everything.");
  console.log("Open data\\backup.json and set secondDir (a USB drive or a synced folder). See the Recovery sheet.");
  process.exitCode = 1;
}
const folders = backup.checkFolders(cfg);
if (!folders.ok) { console.log("NOT READY: " + folders.error); process.exit(1); }

let allOk = true;
for (const dir of [cfg.dir, ...cfg.copyDirs]) {
  const file = path.join(dir, "backup-test.txt");
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, "Backup test " + new Date().toISOString());
    fs.unlinkSync(file);
    console.log("OK      " + dir);
  } catch (err) {
    allOk = false;
    console.log(`FAILED  ${dir}  (${err.message}) - is the USB drive plugged in?`);
  }
}
console.log("");
if (allOk && cfg.copyDirs.length) console.log("All backup places work. The server saves a copy after every change and a dated copy every day.");
else if (!allOk) { console.log("Fix the place(s) marked FAILED in data\\backup.json."); process.exitCode = 1; }
