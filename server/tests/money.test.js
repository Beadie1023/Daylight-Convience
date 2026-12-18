const { test } = require("node:test");
const assert = require("node:assert/strict");
const { dollarsToCents, centsToDollars } = require("../money");

test("money round-trip as integer cents", () => {
  assert.equal(dollarsToCents(12.34), 1234);
  assert.equal(centsToDollars(1234), 12.34);
  assert.equal(dollarsToCents("19.99"), 1999);
  assert.equal(centsToDollars(1999), 19.99);
  assert.equal(dollarsToCents(0), 0);
  assert.equal(dollarsToCents(1), 100);
  assert.equal(centsToDollars(dollarsToCents(0.1)), 0.1);
});
