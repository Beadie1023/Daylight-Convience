#!/usr/bin/env node
/**
 * Restore the shop database from a backup.
 *
 *   node server/restore.js                       lists the backups that are available
 *   node server/restore.js data\backups\pos-2026-11-14-210000.db
 *
 * Stop the POS server first. The database being replaced is moved into a "before-restore-..."
 * folder inside data, so nothing is lost if you picked the wrong backup.
 */
const path = require("node:path");
const { openDatabase } = require("./db");
const backup = require("./backup");

const DB_PATH = process.env.DB_PATH || path.join(backup.DATA_DIR, "pos.db");
const arg = process.argv[2];
const cfg = backup.readConfig(path.dirname(DB_PATH));

if (!arg) {
  const places = [["This PC", cfg.dir]];
  cfg.copyDirs.forEach((d, i) => places.push([i === 0 ? "Second place" : `Another place ${i + 1}`, d]));
  for (const [label, dir] of places) {
    const list = backup.listBackups(dir);
    console.log(`${label}: ${dir}`);
    const latest = backup.latestAt(dir);
    if (latest) console.log(`   ${backup.LATEST_NAME}   ${latest.toLocaleString()}   (saved after the last change: the newest of all)`);
    if (!list.length && !latest) console.log("   (no backups found)");
    list.slice(0, 15).forEach((b) => console.log(`   ${b.name}   ${new Date(b.at).toLocaleString()}   ${(b.size / 1048576).toFixed(1)} MB`));
  }
  console.log("\nTo restore one:  node server/restore.js <path to the backup file>");
  process.exit(0);
}

const r = backup.restoreBackup(arg, DB_PATH);
if (!r.ok) {
  console.error("NOT RESTORED: " + r.error);
  process.exit(1);
}
// Open it once so any newer database updates are applied, then report what is inside.
const db = openDatabase(DB_PATH);
db.close();
console.log("Restored from " + r.from);
if (r.movedAside) console.log("The database it replaced was kept in: " + r.movedAside);
console.log("Inside: " + Object.entries(r.counts).filter(([, v]) => v !== null).map(([k, v]) => `${v} ${k.replace("_", " ")}`).join(", "));
console.log("Now start the server again:  node server/index.js");
