/**
 * The tax and totals engine for the server.
 *
 * The code lives in js/tax-engine.js so that the till screen in the browser and
 * the server run the very same arithmetic (rounding to the cent at each step,
 * the discount reducing the tax, tax-included pricing, tax classes). This file
 * only hands it to the rest of the server under its long-standing name.
 */
module.exports = require("../js/tax-engine.js");
