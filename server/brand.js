"use strict";
// The shop's short mark (for example "KB" for "KTAR Building Supplies"), used by the desktop icon scripts.
// The till's own copy of this rule is brandInitials() in app.js; a test keeps the two identical.
const SKIP = new Set(["and", "the", "of", "for", "ltd", "inc", "llc", "co", "limited", "company"]);

function brandInitials(name) {
  const words = String(name || "").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
  if (!words.length) return "POS";
  const main = words.filter((w) => !SKIP.has(w.toLowerCase()));
  const use = main.length ? main : words;
  if (use.length === 1) return Array.from(use[0]).slice(0, 2).join("").toUpperCase();
  return (Array.from(use[0])[0] + Array.from(use[1])[0]).toUpperCase();
}

module.exports = { brandInitials };
