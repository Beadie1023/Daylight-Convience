/**
 * Reset a staff PIN from the main PC when nobody can sign in.
 * Anyone who can run this has access to the main PC, so it needs no old PIN.
 *
 * Usage: node server/reset-pin.js "Staff Name" 482915
 */
const { openDatabase } = require("./db");
const { resetPinByName } = require("./staff");

function main() {
  const [name, pin] = process.argv.slice(2);
  if (!name || !pin) {
    console.log('Usage: node server/reset-pin.js "Staff Name" NEW_PIN');
    process.exitCode = 1;
    return;
  }
  const db = openDatabase();
  const r = resetPinByName(db, name, pin);
  db.close();
  if (!r.ok) {
    console.log("Not changed: " + r.error);
    process.exitCode = 1;
    return;
  }
  console.log(`PIN changed for ${r.value.name}. Restart the server to sign everyone out.`);
}

if (require.main === module) main();
module.exports = { main };
