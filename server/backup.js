/**
 * Backups and restore.
 *
 * A backup is a complete, consistent copy of the shop database (pos.db), made while the shop keeps
 * selling. It is made with SQLite's own "VACUUM INTO", which never copies a half-written file.
 *
 * - Each backup is checked right after it is made (SQLite's integrity check, plus the row counts),
 *   so a broken copy is reported at once instead of being found on the day it is needed.
 * - A second copy goes to another place (a USB drive, a second disk, a cloud-synced folder). If that
 *   place is missing, the first copy still stands and the problem is reported.
 * - Old backups are cleared away, keeping the newest few in each place.
 * - The server makes one every day. The shop PC may be switched off at night, so it also makes one
 *   when it starts, if the last one is more than a day old.
 * - Restoring (server/restore.js) refuses to run while the server is on, checks the backup first and
 *   keeps the database it replaces, so a restore can itself be undone.
 *
 * - After every change (a sale, an edit, stock received...) the server also saves the newest state
 *   as one file, pos-latest.db, in every place, a couple of seconds later and no more than once
 *   every few seconds. So if the disk dies mid-day, you lose minutes, not the day. It is checked
 *   the same way and never touches the dated daily copies.
 *
 * Settings live in data/backup.json (all optional):
 *   { "secondDir": "E:\\POS-backups", "moreDirs": ["G:\\My Drive\\POS-backups"], "keep": 30, "hour": 21 }
 * or in the POS_BACKUP_DIR2 environment variable for the second place. The places must be
 * different folders, not inside each other (node server/check-backup.js checks this).
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const DATA_DIR = path.join(__dirname, "..", "data");
const NAME_RE = /^pos-(\d{4})-(\d{2})-(\d{2})-(\d{6})\.db$/;
const COUNT_TABLES = ["products", "customers", "sales", "payments", "returns", "layaways", "shifts", "staff", "audit_log"];

function pad(n, w = 2) { return String(n).padStart(w, "0"); }

function stamp(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function readConfig(dataDir = DATA_DIR, env = process.env) {
  let file = {};
  try { file = JSON.parse(fs.readFileSync(path.join(dataDir, "backup.json"), "utf8")); } catch { /* none yet */ }
  const keep = Math.floor(Number(file.keep));
  const hour = Number(file.hour);
  const secondDir = String(env.POS_BACKUP_DIR2 || file.secondDir || "").trim() || null;
  const moreDirs = (Array.isArray(file.moreDirs) ? file.moreDirs : [])
    .map((d) => String(d || "").trim().replace(/^"|"$/g, "")).filter(Boolean);
  return {
    dir: path.join(dataDir, "backups"),
    secondDir,
    moreDirs,
    // every place a copy goes besides the main PC, without repeats
    copyDirs: [...new Set([secondDir, ...moreDirs].filter(Boolean))],
    keep: keep >= 2 && keep <= 365 ? keep : 30,
    hour: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 21
  };
}

const LATEST_NAME = "pos-latest.db";

/** The settings in force: the file and environment, then anything passed in (used by tests and tools). */
function effectiveConfig(options = {}) {
  const cfg = { ...readConfig(options.dataDir), ...(options.config || {}) };
  const o = options.config || {};
  if (!("copyDirs" in o) && ("secondDir" in o || "moreDirs" in o)) {
    cfg.copyDirs = [...new Set([cfg.secondDir, ...(cfg.moreDirs || [])].filter(Boolean))];
  }
  return cfg;
}

function sameOrNested(a, b) {
  const norm = (x) => path.resolve(x).replace(/[\\/]+$/, "").toLowerCase();
  const x = norm(a), y = norm(b);
  return x === y || x.startsWith(y + path.sep) || y.startsWith(x + path.sep) || x.startsWith(y + "/") || y.startsWith(x + "/");
}

/** The main place and the copy places must be different folders, not inside each other. */
function checkFolders(cfg) {
  const all = [cfg.dir, ...cfg.copyDirs];
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      if (sameOrNested(all[i], all[j])) {
        return { ok: false, error: `These must be different places, not inside each other: ${all[i]} and ${all[j]}` };
      }
    }
  }
  return { ok: true };
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** Open a backup file read-only, run SQLite's integrity check and count the main tables. */
function verifyFile(file) {
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const check = db.prepare("PRAGMA integrity_check").all().map((r) => Object.values(r)[0]);
    if (check.length !== 1 || check[0] !== "ok") return { ok: false, error: `Integrity check failed: ${check.slice(0, 3).join("; ")}` };
    const counts = {};
    for (const t of COUNT_TABLES) {
      try { counts[t] = db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c; } catch { counts[t] = null; }
    }
    if (counts.products === null) return { ok: false, error: "This does not look like a shop database (no items table)." };
    return { ok: true, counts };
  } catch (err) {
    return { ok: false, error: `Could not read the file: ${err.message}` };
  } finally {
    try { if (db) db.close(); } catch { /* ignore */ }
  }
}

function listBackups(dir) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter((n) => NAME_RE.test(n)).sort().reverse().map((name) => {
    const m = NAME_RE.exec(name);
    const st = fs.statSync(path.join(dir, name));
    return { name, size: st.size, at: new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4].slice(0, 2)), Number(m[4].slice(2, 4)), Number(m[4].slice(4, 6))).toISOString() };
  });
}

function prune(dir, keep) {
  const all = listBackups(dir);
  const gone = all.slice(keep);
  gone.forEach((b) => { try { fs.unlinkSync(path.join(dir, b.name)); } catch { /* ignore */ } });
  return gone.length;
}

/**
 * Make a backup now. Never throws for a problem with the copy itself: it answers { ok: false, error }.
 * ok means the first copy was made and checked. secondOk says whether the second place worked too.
 */
function backupNow(db, options = {}) {
  const cfg = effectiveConfig(options);
  const when = options.now || new Date();
  const name = `pos-${stamp(when)}.db`;
  const result = { ok: false, name, at: when.toISOString(), secondDir: cfg.secondDir, secondOk: null, secondError: null };
  try {
    fs.mkdirSync(cfg.dir, { recursive: true });
    const target = path.join(cfg.dir, name);
    if (fs.existsSync(target)) fs.unlinkSync(target);
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
    const v = verifyFile(target);
    if (!v.ok) { try { fs.unlinkSync(target); } catch { /* ignore */ } return { ...result, error: v.error }; }
    result.ok = true;
    result.counts = v.counts;
    result.size = fs.statSync(target).size;
    result.pruned = prune(cfg.dir, cfg.keep);

    result.copies = [];
    for (const dir of cfg.copyDirs) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        const copy = path.join(dir, name);
        fs.copyFileSync(target, copy);
        if (sha256(copy) !== sha256(target)) throw new Error("The copy did not match the original.");
        prune(dir, cfg.keep);
        result.copies.push({ dir, ok: true });
      } catch (err) {
        result.copies.push({ dir, ok: false, error: err.message });
      }
    }
    if (cfg.copyDirs.length) {
      const bad = result.copies.find((c) => !c.ok);
      result.secondOk = !bad;
      result.secondError = bad ? (cfg.copyDirs.length > 1 ? `${bad.dir}: ${bad.error}` : bad.error) : null;
    }
    return result;
  } catch (err) {
    return { ...result, error: err.message };
  }
}

/** When did the newest backup in this place happen? (null if none) */
function lastBackupAt(dir) {
  const all = listBackups(dir);
  return all.length ? new Date(all[0].at) : null;
}

function isDue(dir, hour, now = new Date()) {
  const last = lastBackupAt(dir);
  if (!last) return true;
  const age = now.getTime() - last.getTime();
  if (age > 24 * 3600 * 1000) return true;           // missed a whole day (the PC was off): catch up now
  // otherwise once a day, at or after the chosen hour
  const sameDay = last.toDateString() === now.toDateString();
  return !sameDay && now.getHours() >= hour;
}

/**
 * Run backups on a timer for as long as the server is on. The newest result is kept for the
 * "Backups" screen. Returns { stop, last, runNow }.
 */
function startScheduler(db, options = {}) {
  const state = { last: null };
  const log = options.log || (() => {});
  function run() {
    const r = backupNow(db, options);
    state.last = r;
    if (options.onResult) options.onResult(r);
    if (!r.ok) log(`BACKUP FAILED: ${r.error}`);
    else if (r.secondDir && !r.secondOk) log(`Backup ${r.name} saved, but the second copy FAILED (${r.secondDir}): ${r.secondError}`);
    else log(`Backup ${r.name} saved${r.secondDir ? " and copied to " + r.secondDir : ""}.`);
    return r;
  }
  function tick() {
    const cfg = effectiveConfig(options);
    if (isDue(cfg.dir, cfg.hour)) run();
  }
  const first = setTimeout(tick, options.firstDelayMs ?? 30 * 1000);
  const timer = setInterval(tick, options.everyMs ?? 10 * 60 * 1000);
  if (first.unref) first.unref();
  if (timer.unref) timer.unref();
  return { stop() { clearTimeout(first); clearInterval(timer); }, get last() { return state.last; }, runNow: run };
}

/** Write one file atomically: build it beside the target, check it, then swap it in. */
function swapIn(tmp, target) {
  try { fs.unlinkSync(target); } catch { /* none yet */ }
  fs.renameSync(tmp, target);
}

/**
 * Save the newest state of the shop as pos-latest.db in the main place and every copy place.
 * Each file is checked before it replaces the old one, so a failure never destroys the last good copy.
 * Never throws: answers { ok, places: [{ dir, ok, error }] }. ok means the main place worked.
 */
function saveLatest(db, options = {}) {
  const cfg = effectiveConfig(options);
  const at = (options.now || new Date()).toISOString();
  const result = { ok: false, at, places: [] };
  let mainFile = null;
  try {
    fs.mkdirSync(cfg.dir, { recursive: true });
    const tmp = path.join(cfg.dir, LATEST_NAME + ".tmp");
    try { fs.unlinkSync(tmp); } catch { /* none */ }
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    const v = verifyFile(tmp);
    if (!v.ok) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } return { ...result, error: v.error }; }
    mainFile = path.join(cfg.dir, LATEST_NAME);
    swapIn(tmp, mainFile);
    result.ok = true;
    result.counts = v.counts;
    result.places.push({ dir: cfg.dir, ok: true });
  } catch (err) {
    return { ...result, error: err.message };
  }
  for (const dir of cfg.copyDirs) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = path.join(dir, LATEST_NAME + ".tmp");
      fs.copyFileSync(mainFile, tmp);
      if (sha256(tmp) !== sha256(mainFile)) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } throw new Error("The copy did not match the original."); }
      swapIn(tmp, path.join(dir, LATEST_NAME));
      result.places.push({ dir, ok: true });
    } catch (err) {
      result.places.push({ dir, ok: false, error: err.message });
    }
  }
  return result;
}

/** When was pos-latest.db last written in this place? (null if never) */
function latestAt(dir) {
  try { return fs.statSync(path.join(dir, LATEST_NAME)).mtime; } catch { return null; }
}

/**
 * Save pos-latest.db shortly after the shop's data changes. Call notify() after every change.
 * Changes are gathered: the save happens delayMs after the last change, and never more often
 * than once per minGapMs, so a busy till does not keep the disk busy. A change that arrives
 * while a save is waiting is covered by that save. Returns { notify, flush, stop, last }.
 */
function startChangeBackup(db, options = {}) {
  const delayMs = options.delayMs ?? 2000;
  const minGapMs = options.minGapMs ?? 15000;
  const log = options.log || (() => {});
  const state = { timer: null, dirty: false, lastRun: 0, last: null, stopped: false };
  let lastProblem = "";
  function run() {
    state.timer = null;
    if (!state.dirty) return state.last;
    state.dirty = false;
    state.lastRun = Date.now();
    const r = saveLatest(db, options);
    state.last = r;
    if (options.onResult) options.onResult(r);
    const bad = r.ok ? r.places.filter((p) => !p.ok) : [];
    const problem = !r.ok ? `Latest copy FAILED: ${r.error}` : bad.length ? `Latest copy failed in ${bad.map((p) => `${p.dir} (${p.error})`).join("; ")}` : "";
    if (problem !== lastProblem) { if (problem) log(problem); else log("Latest copy is saving everywhere again."); lastProblem = problem; }
    return r;
  }
  function notify() {
    if (state.stopped) return;
    state.dirty = true;
    if (state.timer) return;
    const wait = Math.max(delayMs, state.lastRun + minGapMs - Date.now());
    state.timer = setTimeout(run, wait);
    if (state.timer.unref) state.timer.unref();
  }
  function flush() { if (state.timer) { clearTimeout(state.timer); state.timer = null; } return run(); }
  function stop() { state.stopped = true; if (state.timer) { clearTimeout(state.timer); state.timer = null; } }
  return { notify, flush, stop, get last() { return state.last; } };
}

/**
 * Put a backup back as the shop database. Used by server/restore.js.
 * Refuses if the server is running. The database it replaces is moved aside, not deleted.
 */
function restoreBackup(backupFile, dbPath, options = {}) {
  const src = path.resolve(backupFile);
  const dst = path.resolve(dbPath);
  if (!fs.existsSync(src)) return { ok: false, error: `Backup file not found: ${src}` };
  const pidFile = path.join(path.dirname(dst), "server.pid");
  if (fs.existsSync(pidFile)) {
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    let alive = false;
    try { process.kill(pid, 0); alive = pid !== process.pid; } catch (e) { alive = e.code === "EPERM"; }
    if (alive && !options.force) return { ok: false, error: `The POS server is running (process ${pid}). Stop it first, then restore.` };
  }
  const v = verifyFile(src);
  if (!v.ok) return { ok: false, error: `This backup is not usable: ${v.error}` };

  const stampNow = stamp(options.now || new Date());
  const asideDir = path.join(path.dirname(dst), `before-restore-${stampNow}`);
  let movedAside = null;
  if (fs.existsSync(dst)) {
    fs.mkdirSync(asideDir, { recursive: true });
    for (const suffix of ["", "-wal", "-shm"]) {
      const f = dst + suffix;
      if (fs.existsSync(f)) fs.renameSync(f, path.join(asideDir, path.basename(f)));
    }
    movedAside = asideDir;
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  const after = verifyFile(dst);
  if (!after.ok || sha256(dst) !== sha256(src)) {
    // put things back the way they were
    try { fs.unlinkSync(dst); } catch { /* ignore */ }
    if (movedAside) for (const suffix of ["", "-wal", "-shm"]) {
      const f = path.join(movedAside, path.basename(dst) + suffix);
      if (fs.existsSync(f)) fs.renameSync(f, dst + suffix);
    }
    return { ok: false, error: "The restored file did not check out, so the old database was put back." };
  }
  return { ok: true, counts: after.counts, movedAside, from: src };
}

module.exports = { readConfig, backupNow, verifyFile, listBackups, prune, isDue, startScheduler, restoreBackup, lastBackupAt, checkFolders, saveLatest, latestAt, startChangeBackup, LATEST_NAME, DATA_DIR };
