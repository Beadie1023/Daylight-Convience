/**
 * Money helpers for the server.
 *
 * Screens still show dollars, but SQLite only stores whole cents (integers).
 * Convert at the edge when reading a backup or sending a number to the till.
 * Do not use this to change how the current register calculates VAT.
 */

function dollarsToCents(value) {
  if (value === null || value === undefined || value === "") return 0;
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new Error(`Not a number of dollars: ${value}`);
  }
  return Math.round(n * 100);
}

function centsToDollars(cents) {
  const n = Number(cents);
  if (!Number.isFinite(n)) {
    throw new Error(`Not a number of cents: ${cents}`);
  }
  return n / 100;
}

module.exports = { dollarsToCents, centsToDollars };
