Demo shops (made-up data only)

The easy way: on the main PC double-click LOAD-DEMO.bat (in the POS folder) and pick a demo.
Your current shop data is set aside, not deleted. A new install (INSTALL-STORE.bat) also offers
the same list when it asks what to load: choose D.

grocery-shop.json            Grocery store. 30 items, prices include tax (GST 5%).
                             Shows tax classes: milk and rice zero-rated, produce exempt,
                             paracetamol a made-up 2.5% "Reduced rate". Items sold by the kg.
food-products-shop.json      Food products retailer. 28 packaged / specialty items and gift
                             baskets, some sold by the lb. VAT 10% added to prices.
kitchen-store.json           Kitchen and cooking store. 36 items (knives, cookware, bakeware,
                             appliances). VAT 10% added to prices. A trade-account customer.
hardware-shop.json           The original sample shop (about 3,700 items). VAT 10% added.

The tax classes in the demos are examples for testing only, not a statement of any
country's tax rules.

To add your own demo: put the .json file in this folder and add a line to demos.json.

By hand (advanced): loading a demo ADDS to whatever is already in the database, so start from
an empty one. Stop the server, move data\pos.db aside, then:
  node server/import.js demo/grocery-shop.json
and start the server again.
