/**
 * Staff PINs, sign-in sessions and wrong-PIN lockouts.
 *
 * - PINs are never stored as typed. New PINs use scrypt (built into Node).
 *   PINs saved by the old single-till version use a plain salted SHA-256; they
 *   still work, and are upgraded to scrypt the first time that person signs in.
 * - A sign-in gives the register a random token. Tokens live in memory only,
 *   so restarting the server signs everyone out. That is intended.
 * - Five wrong PINs for one person lock that person out for five minutes.
 */

const crypto = require("node:crypto");

const SESSION_IDLE_MS = 2 * 60 * 60 * 1000; // signed out after 2 hours of no use
const MAX_FAILS = 5;
const LOCK_MS = 5 * 60 * 1000;

const WEAK_PINS = ["1234", "12345", "123456", "1234567", "12345678", "4321", "0123", "2580", "1212", "6969"];

function isWeakPin(pin) {
  return /^(\d)\1+$/.test(pin) || WEAK_PINS.includes(pin);
}

// Returns a message if the PIN is not acceptable, or null if it is fine.
function checkPinRules(pin) {
  const p = String(pin == null ? "" : pin).trim();
  if (!/^\d{4,8}$/.test(p)) return "PIN must be 4 to 8 digits.";
  if (isWeakPin(p)) return "That PIN is too easy to guess. Avoid repeats and 1234-style runs.";
  return null;
}

function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(pin), salt, 32).toString("hex");
  return { pin_hash: "scrypt:" + hash, pin_salt: salt };
}

function sameHex(a, b) {
  const x = Buffer.from(String(a), "utf8");
  const y = Buffer.from(String(b), "utf8");
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// The old till: SHA-256 of "salt:pin", then 2000 rounds of SHA-256 of (hash + salt).
function legacyHash(pin, salt) {
  const sha = (s) => crypto.createHash("sha256").update(s, "ascii").digest("hex");
  let h = sha(`${salt}:${pin}`);
  for (let i = 0; i < 2000; i++) h = sha(h + salt);
  return h;
}

// -> { ok, legacy }   legacy = matched an old-style hash (caller should upgrade it)
function verifyPin(row, pin) {
  if (!row || !row.pin_hash || !row.pin_salt) return { ok: false, legacy: false };
  const p = String(pin == null ? "" : pin);
  if (row.pin_hash.startsWith("scrypt:")) {
    const h = crypto.scryptSync(p, row.pin_salt, 32).toString("hex");
    return { ok: sameHex("scrypt:" + h, row.pin_hash), legacy: false };
  }
  return { ok: sameHex(legacyHash(p, row.pin_salt), row.pin_hash), legacy: true };
}

class SessionStore {
  constructor(now = Date.now) {
    this.now = now;
    this.sessions = new Map();
  }

  create(staff) {
    const token = crypto.randomBytes(32).toString("hex");
    this.sessions.set(token, { staffId: staff.id, name: staff.name, role: staff.role, last: this.now() });
    return token;
  }

  // Returns the session and counts this as activity, or null if missing/expired.
  get(token) {
    if (!token) return null;
    const s = this.sessions.get(token);
    if (!s) return null;
    if (this.now() - s.last > SESSION_IDLE_MS) {
      this.sessions.delete(token);
      return null;
    }
    s.last = this.now();
    return s;
  }

  // After a name or role change, anyone still signed in as that person gets the new values.
  refreshStaff(staffId, { name, role }) {
    for (const s of this.sessions.values()) {
      if (s.staffId === staffId) { s.name = name; s.role = role; }
    }
  }

  destroy(token) {
    this.sessions.delete(token);
  }

  destroyForStaff(staffId, exceptToken) {
    for (const [token, s] of this.sessions) {
      if (s.staffId === staffId && token !== exceptToken) this.sessions.delete(token);
    }
  }
}

class LoginThrottle {
  constructor(now = Date.now) {
    this.now = now;
    this.map = new Map();
  }

  // Seconds still locked, or 0.
  lockedFor(key) {
    const e = this.map.get(key);
    if (!e || e.until <= this.now()) return 0;
    return Math.ceil((e.until - this.now()) / 1000);
  }

  fail(key) {
    const e = this.map.get(key) || { fails: 0, until: 0 };
    if (e.until && e.until <= this.now()) { e.fails = 0; e.until = 0; }
    e.fails += 1;
    if (e.fails >= MAX_FAILS) {
      e.until = this.now() + LOCK_MS;
      e.fails = 0;
    }
    this.map.set(key, e);
    return this.lockedFor(key);
  }

  reset(key) {
    this.map.delete(key);
  }
}

module.exports = {
  SESSION_IDLE_MS, MAX_FAILS, LOCK_MS,
  isWeakPin, checkPinRules, hashPin, verifyPin, legacyHash,
  SessionStore, LoginThrottle
};
