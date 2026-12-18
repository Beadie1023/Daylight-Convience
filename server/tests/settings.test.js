const { test } = require("node:test");
const assert = require("node:assert/strict");
const { withServer } = require("./helpers");

test("settings save and load through GET/PUT /api/settings", async () => {
  await withServer(async ({ base }) => {
    const first = await fetch(`${base}/api/settings`);
    assert.equal(first.status, 200);
    const empty = await first.json();
    assert.equal(empty.settings.setupComplete, false);
    assert.equal(empty.settings.shopName, "");

    const payload = {
      shopName: "Demo Corner Shop",
      address: "10 High Street\nSample Town",
      phone: "555-0110",
      receiptFooter: "Please come again",
      currencyName: "dollars",
      currencySymbol: "$",
      decimalPlaces: 2,
      cashRounding: { incrementCents: 5, mode: "nearest" },
      taxes: [{ name: "GST", rate: 5 }],
      pricesIncludeTax: true,
      customerTaxIdLabel: "Tax ID",
      receiptWidth: "80mm",
      language: "en",
      setupComplete: true
    };
    const saved = await fetch(`${base}/api/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    assert.equal(saved.status, 200);
    const body = await saved.json();
    assert.equal(body.settings.shopName, "Demo Corner Shop");
    assert.equal(body.store.storeName, "Demo Corner Shop");
    assert.equal(body.store.addr1, "10 High Street");
    assert.equal(body.store.footer, "Please come again");
    assert.equal(body.settings.pricesIncludeTax, true);
    assert.equal(body.settings.taxes[0].name, "GST");

    const again = await (await fetch(`${base}/api/settings`)).json();
    assert.equal(again.settings.shopName, "Demo Corner Shop");
    assert.equal(again.settings.taxes[0].rate, 5);
  });
});
