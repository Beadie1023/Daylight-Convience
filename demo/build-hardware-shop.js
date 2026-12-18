/**
 * Builds demo/hardware-shop.json from the fake seed files.
 * Shop name and address are generic. This is not a real business.
 */
const fs = require("node:fs");
const path = require("node:path");
const { fakeHardwareBackup } = require("../server/tests/helpers");

const out = path.join(__dirname, "hardware-shop.json");
fs.writeFileSync(out, JSON.stringify(fakeHardwareBackup(), null, 2));
console.log("Wrote", out);
