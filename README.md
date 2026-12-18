# Shop POS (multi-register, Stage 1)

A point of sale for a small shop. One PC on the shop network holds the data. Other tills open it in Chrome or Edge. No internet is required.

This copy still uses the existing till screens. Stage 1 adds a small server, a shared database, a first-run setup screen, and a way to load a backup from the old single-computer app.

Tax names, rates, currency and whether shelf prices include tax are shop settings. The software can calculate and report figures you enter; it does not file tax returns and it is not tax advice. Ask your accountant to confirm the settings.

## Running the server

You need Node.js version 22 or newer on the main PC (the one that will stay on during opening hours).

1. Install Node.js from https://nodejs.org (choose the LTS build). On the install screen, leave “Add to PATH” ticked.
2. Open a terminal in this folder. On Windows: File Explorer, click the folder address bar, type `cmd`, press Enter.
3. Check the version:

   `node -v`

   You should see v22 or higher.

4. Start the server:

   `node server/index.js`

5. On that same PC, open Chrome or Edge and go to http://localhost:3000
6. On other tills, open http://MAIN-PC:3000 (replace MAIN-PC with the main computer’s name or its address on the shop network, for example http://192.168.1.50:3000). Ask whoever looks after the router to give the main PC a fixed address.

There is nothing to install with npm. The server uses only tools that come with Node.

### First-run setup

The first time the server starts with an empty database, the till shows a setup form. Fill in:

- shop name, address, phone, and the line printed at the bottom of a receipt
- currency name and symbol, and how many decimal places to show
- optional cash rounding (leave blank if you do not round cash)
- one or more named taxes and their rates
- whether the prices on the shelf already include tax
- an optional label for a customer tax ID (rename it to match your country, or leave it blank)
- receipt width
- language (English only for now)

Save. Those shop details are what the next printed receipt will show. If you skip this and still have old details in the browser from the previous app, the setup form stays until you save.

This is not tax advice. Your accountant should confirm names, rates and whether prices include tax.

### Load a backup from the old till

If you already used the single-computer POS, on that copy go to Settings and export a backup JSON file. Then, with the server stopped or in another terminal:

`node server/import.js path\to\pos-backup.json`

Dollars in the file are stored as whole cents in the database. The command prints how many rows went into each table. If the file is bad, it changes nothing.

Made-up demo shops (not a real business) are in the `demo` folder: a grocery store, a food products retailer, a kitchen and cooking store, and the original hardware shop. `demo/demos.json` is the list shown in the menus.

- **First install:** `SETUP.bat` and `INSTALL-STORE.bat` offer the demo shops as a menu when the PC has no shop data yet.
- **Switch later:** double-click `LOAD-DEMO.bat` in the POS folder. It asks which demo, stops the server, sets your current data aside in `data\before-demo-<date and time>` (nothing is deleted, and it is put back if the load fails), loads the demo and starts the server again.
- **By hand:** `node server/import.js demo/grocery-shop.json`. This *adds* to the database, so start from an empty one.

To add your own demo shop, put its `.json` in `demo` and add a line to `demo/demos.json`.

### Tests

From this folder:

`node --test`

Every test should pass before you use the till with real sales.

### Where the data lives

The database file is `data/pos.db`. Copy that file to a USB drive or another PC if you need a backup. Do not put live customer or sales files into email or chat with the developer.

## Old single-computer till

The screens are the same as before. Until later stages, sales still save in the browser on each till. The server is already sharing shop settings and will share stock and sales in Stage 2 onward. Keep exporting a backup from Settings at the end of the day until that work is done.

## Server test mode (Stage 2, steps 1 to 4)

Items and customers can be loaded from, and saved to, the shop server instead of this computer's own storage. It is **off by default**, so the till works exactly as before until you switch it on.

- Switch on: open `http://localhost:3000/?useServer=1` (on a register: `http://MAIN-PC:3000/?useServer=1`). The browser remembers it.
- Switch off: open `?useServer=0` in the address (managers only; a till switched off this way keeps its sales on that computer, not on the shop server).
- The yellow bar at the bottom of the screen only appears when something needs attention (connecting, sign-in needed, server unreachable). It used to say "Server test mode" all the time; that is gone, and so is its "switch back" link.
- Put your items and customers on the server first: `node server/import.js backup.json`.
- **Saved to the server:** adding and editing items, adding and editing customers. Two registers see the same lists after a refresh.
- **Removing an item** switches it off. It is never erased, and old receipts are not affected.
- **If two people edit the same item or customer at once**, the second save is refused with a message, the list refreshes, and nothing is overwritten.
- Every change is written to the server's audit log with the cashier name and register.
- Stock counts, receiving stock and stock adjustments are saved on the server (Stage 3 and Stage 5).
- Bulk tools (import items or customers from CSV, restore a backup, load the QuickBooks list, clean up ST- items) are turned off in server mode. Load data with `node server/import.js` instead.
- Server mode keeps its own separate storage in the browser, so it never touches the data the old till saved.

### Staff, PINs and sign-in (Stage 2, step 3)

Staff are kept on the server, so every register has the same people. PINs are stored with scrypt (built into Node) and are never sent back to a screen or written to the log. PINs from the old single-till version still work and are upgraded the first time that person signs in.

- **Add staff:** Settings, Staff, Add staff. PIN is 4 to 8 digits; easy ones such as 1111 or 1234 are refused. "Remove" switches a person off (never erased). There is always at least one manager.
- **Sign-in is off by default.** While it is off, anyone on the shop network can use the till, and the name in the log comes from the register, as in step 2.
- **To turn it on:** add a manager with a PIN, then in Settings tick "Require staff to sign in with a PIN at every register" and Save Settings. The server refuses to turn it on until a manager with a PIN exists.
- **When it is on:** every register must sign in. Cashiers can ring up and manage customers, but cannot change items, staff or settings (the server enforces this, not just the screen). The name in the log is the signed-in person's, whatever a register claims. Five wrong PINs lock that person for five minutes. A sign-in ends after 2 hours of no use, or when the server restarts, or when the person is removed or their PIN or role changes.
- **Forgot the only manager PIN:** on the main PC run `node server/reset-pin.js "Name" NEWPIN`.
- **Starter data files:** once sign-in is on, `inventory-seed.js` and `customers-seed.js` are served empty, so nobody can read the item list without signing in.
- **Shop details** (name, address, phone, receipt footer) saved on the Settings screen now go to the server, so every register prints the same header. Email, VAT number, register ID and the cash drawer stay on each register.

Not covered yet: sign-in uses plain HTTP on the shop network (no encryption), which is fine on a private wired or Wi-Fi network you control but should not be exposed to the internet.

### Held sales and quotes (Stage 2, step 4)

Held sales and quotes are now kept on the server, so any register can recall another register's held sale or sell another register's quote.

- **Each register needs its own Register ID** (Settings, "Register ID", for example `REG-01` and `REG-02`). Set it once and do not change it. The server uses it to number documents, such as `REG01-H00001` for a held sale and `REG02-Q00001` for a quote, so two registers can never clash. A new Register ID shows up on the server as a new register the first time it is used (up to 20).
- **Hold / Recall:** Recall always loads the current list from the server. A held sale can be recalled by only one register: if two try at the same moment, one gets it and the other is told it is gone. Recalled sales are marked, never deleted.
- **Quotes:** saved on the server with the next number for that register, then printed. If the server cannot save the quote, nothing is printed. A quote can be sold only once. Before a register loads a quote to sell, it checks with the server that the quote has not been declined or sold elsewhere. Declining and "Delete" change the quote's status; a deleted quote is hidden, not erased.
- **Old data:** `node server/import.js backup.json` now also brings in held sales and quotes from an old till backup.
- **Not on the server yet:** the sale itself. When a quote is sold, the server is told the quote is sold, but the receipt number still comes from the till. Stage 3 moves checkout, stock and receipt numbers to the server and does this in one step.
- Holding a sale does not reserve stock, as before.

### Checkout on the server (Stage 3, step A)

In server mode a sale is now taken by the server, in one all-or-nothing step: the sale, its lines and payments, the stock reduction, the receipt number and (if the sale came from a quote) marking the quote sold. If anything fails, none of it is saved and no receipt number is used up.

- **The server works out the money.** The register sends what was rung up; the server looks up each item itself (stock, cost, whether it carries tax), works out the totals with the tax engine (`server/tax.js`), and builds the cash, card and split payments. If the total on the register's screen differs from the server's, nothing is charged and the register is told.
- **The money rules are the till's.** `server/tax.js` gives the same answers as the till's own formulas (10% VAT added per line, the discount reducing the VAT): a test compares the two on 5,000 random sales. It also supports shops whose prices already include tax, and several named taxes. Until a shop finishes first-run setup it uses the till's 10% VAT; after setup it uses the tax settings. If a register's screen still adds tax the old way for a shop set to tax-included prices, the sale is refused instead of charged wrongly.
- **Two registers can never sell the same last item.** If there is not enough stock the sale is refused and the register's stock is corrected. Settings has a tick box, "Allow selling more than the stock on hand", for shops whose counts are not accurate: then sales always go through and stock stops at 0. **This is off by default.** Items marked "not tracked" are never blocked.
- **Receipt numbers** come from the register's own counter, for example `REG01-00042` and `REG02-00017`, and never clash.
- **A cashier's discount is limited** to 10% of the sale unless a manager does it (when sign-in is on). The server checks this, not only the screen. A cashier can no longer change an item's VAT status or cost from the register.
- **A dropped connection cannot double-charge.** If a register does not hear back, pressing the payment button again sends the same sale with the same reference, and the server answers with the receipt it already saved.
- **Sales history and the end-of-day screen** now include every register's sales (the last 60 days). Each register's cash drawer counts only its own register's cash.
- Stock counts, receiving stock and manual stock adjustments now work in server mode too (see Stage 5, step B). The drawer open/close and shift records are kept by the server.
- The server can already produce a day's totals worked out from its own records: `GET /api/reports/daily?date=2026-11-14` (manager sign-in needed when sign-in is on), and add `&register=REG-01` for one register. A test rebuilds the day from the raw rows and checks it matches.

### Returns and voids on the server (Stage 3, step B)

Returns and voids are manager-only (when sign-in is on) and are handled by the server in one all-or-nothing step each.

- **A return** puts the items back in stock and refunds the way the sale was paid: a card sale refunds to card, and a split sale refunds to card and cash in the same proportions. The refund follows the till's own rules: a partial return refunds the returned lines' share (after any discount), and the return that finishes the sale refunds exactly what is left, so the refunds always add up to exactly what the customer paid. A return needs a reason, cannot be more than what is left to return, and gets its own number (`REG02-R00001`).
- **A void** cancels a whole sale, puts all its items back in stock, and records who, when, at which register and why. A sale with returns cannot be voided, and a voided sale cannot be returned. Nothing is deleted: the sale, its returns and the audit log all stay.
- **Two registers at once:** if two registers try to return the same item at the same moment, only one refund goes through. A return or void on a register with an out-of-date screen is checked against the server's records and refused with a message if it no longer fits.
- **A dropped connection cannot refund twice:** pressing Refund again after no reply sends the same return reference, and the server applies it once.
- **Which drawer?** A refund comes out of the drawer of the register that paid it back, not the register that made the sale. The end-of-day screen counts a sale on the day it was made and takes a return or void off on the day it happened, as before. The server's `/api/reports/daily` follows the same rule and a test checks that it matches the rows in the database.
- **One difference from the old till:** for items sold by length or weight, the till compared quantities with raw decimals and sometimes missed that the last return finished the sale, so a full return could refund one cent too little (about one in ten two-part returns of measured goods). The server compares to 3 decimals, so the refunds add up exactly.

### Layaway on the server (Stage 3, step C)

Layaways are shared by every register. Taking a deposit, taking payments, completing, cancelling and extending are each handled by the server in one all-or-nothing step.

- **Rules come from the shop's settings**, not the code: smallest deposit (default 20% of the total, rounded up to the cent), how long items are held (60 days), and the fee kept on cancelling (10% of what was paid). The Policy boxes on the Layaway screen now save to the server, so every register uses the same rules, and the server enforces them.
- **New layaway:** the server works out the total, checks the deposit (at least the minimum, but not the whole amount), sets the items aside (stock goes down now, with the same "not enough stock" protection as a sale, so two registers cannot promise the same last item), and gives it a number such as `REG01-L00001`.
- **Payments:** can't be more than the balance owing, and sending the same payment twice counts once. If two registers try to take the last of the balance at the same moment, only one goes through.
- **Complete:** only when paid in full. It makes one sale (tender "Layaway") with its own receipt number, and the stock is not reduced again. Its payments are marked as taken earlier, so end-of-day reports count the money on the day it was really paid and not again on the day the layaway is completed. If two registers complete the same layaway at once, they both get the same single sale.
- **Cancel** (manager): the fee is kept (a manager may change it, but never above what was paid), the rest is refunded back the way it was paid, and the items go back in stock. **Extend** (manager) moves the due date.
- **Reports and drawers:** the server's daily report includes layaway money in and out on the day it moved. A register's cash drawer counts the layaway cash it took and the refunds it paid out.
- **Returns and voids of a completed layaway sale** work as for any sale, and refund back by how the customer originally paid.
- **Old till backups** now import returns, voids, layaway payments and cancellations properly, so imported history can be added to (more returned, layaway paid off or cancelled) and old days' reports add up. A void is no longer stored as a fake return.
- **One small difference from the old till:** the till worked out the minimum deposit with decimal arithmetic that, in about 1 in 1,000 totals, asks for one cent too much. The server uses exact arithmetic.


### Cash drawer on the server (Stage 3, step D)
Each register has its own drawer shift. The server works out the expected cash from the database (float, cash sales, layaway cash, paid in/out, minus cash refunds), allows one open drawer per register, freezes the count when closed, and needs a note for a difference of $5 or more. Code: `server/shifts.js`, tests: `server/tests/shifts.test.js`.

### Stage 4: keeping the shop running

**Selling while the server is unreachable.** While online, a register keeps about 20 spare receipt numbers reserved from the server (`POST /api/receipt-numbers`). If the connection drops, a cash or card sale takes the next spare number, prints normally and waits in the register's own storage (`js/outbox.js`). When the server is reachable the sales are sent in order, each with its original time. Numbers can never clash between registers; sending twice saves once; stock never blocks an offline sale (the goods already left) and a price or total mismatch is written to the audit log. Returns, voids, layaways and quotes still need the server. Keep the page open while sales are waiting. Tests: `offline.test.js`, `outbox.test.js`.

**Server did not start by itself, or a till says it cannot reach the server.** On the main PC run `deploy\check-autostart.bat`. It checks Node.js, the start-up task (and which folder it points at), whether the server is answering, the firewall rule, and the end of `data\server.log`. A till now retries every 5 seconds, so after a restart it connects by itself once the server is up.

**A register shows no items although you loaded them.** On the main computer double-click `deploy\find-data.bat`. It asks the running server how many items it holds, lists every `pos.db` on the PC with its item count, and says whether your items went into a different copy of the POS than the one the server runs from (it works with an older server too). Restart the server after updating the POS files: `schtasks /end /tn "Shop POS Server"` then `schtasks /run /tn "Shop POS Server"`.

**Store name and icon.** The green mark, the name in the left menu, the browser tab title and the tab icon all follow the Store name in Settings (for example *KTAR Building Supplies* gives **KB**; the mark takes the first letters of the first two words, ignoring words like *and* and *the*). Until a name is saved they show a neutral **POS**. `INSTALL-STORE.bat` asks for the store name (offering the name already saved, for example one that came in with an imported backup) and draws the desktop icon from it, so *KTAR Hardware* gives a green **KH** icon; an extra register asks the main computer for the name (`GET /api/brand`, open to every register) and draws the same icon. After renaming the store later, double-click `deploy\update-icon.bat` on each computer. The plain green **POS** picture (`icon.ico`, `icon.png`) is used until a name exists, and you can replace those two files to use a shop logo. Windows remembers an icon by its file path, so each mark is saved under its own file name in `C:\ProgramData\ShopPOS`, which is why a new icon shows straight away.

**Silent printing.** New till shortcuts open with `--kiosk-printing`, so receipts print without the print window. For a till that already has the icon, run `deploy\turn-on-silent-printing.bat`, close all Chrome/Edge windows, and reopen the till from the icon. Prints (reports too) go to the Windows default printer, so make the receipt printer the default. It only takes effect when the till is the first Chrome/Edge window opened.

**Backups.** The server makes a checked copy of the database every day (after 21:00, or at start-up if the last is over a day old) into `data/backups`, keeps the newest 30, and copies each to a second place if `data/backup.json` names one (see `data/backup.json.example`). It also saves the newest state as `pos-latest.db` in every place a couple of seconds after any change (a sale, an edit, stock received), no more than once every 15 seconds, so a dead disk costs minutes, not a day; the dated daily copies are not affected. `data/backup.json` can list more than one place: `{ "secondDir": "E:\\POS-backups\\", "moreDirs": ["G:\\My Drive\\POS-backups"] }`. The places must be different folders, not inside each other. Run `deploy\set-backup-folder.bat` once to choose the second place (the setup also asks), and `deploy\test-backup.bat` any time to check every place can be written to. The server saves a first copy a couple of seconds after it starts, and the left menu shows *Auto-backup ON* with the time of the last saved change and where the copy goes. The left menu shows backup health; click it to see details or press *Back up now*. Code: `server/backup.js`.

**Restore.** Stop the server, then `node server/restore.js` lists backups and `node server/restore.js <file>` restores one. It checks the backup first, refuses while the server runs, and keeps the replaced database in `data/before-restore-...`. Tests include a full disaster-and-restore round trip (`backup.test.js`).

**Start with the PC (Windows).** `deploy\install-autostart.bat` (run as Administrator) starts the server at boot, restarts it if it stops, opens port 3000 on private networks and stops the PC sleeping. `show-address.bat` prints the address for the other tills; `stop-pos.bat`, `restore.bat` and `uninstall-autostart.bat` complete the set. These scripts could not be run in the build environment: test them on the main PC.

**Printed sheets** in `docs/`: `setup-sheet.html`, `recovery-sheet.html`, `training-sheet.html` (open and print from a browser).

### Accounting (Stage 5, step A): bills, the VAT return worksheet and profit

A new **Accounting** screen (managers only, server mode only) with three tabs. Code: `server/accounting.js`, `js/accounting.js`; tests: `accounting.test.js`, `accounting-ui.test.js`.

- **Bills and expenses.** The purchase ledger the till did not have. Enter each supplier bill, operating cost, capital item or import (VAT paid at customs) with its amount before VAT and the VAT paid. Each bill gets a register-prefixed number (`R1-B00001`), can be marked paid later, and is **voided, never deleted** (a reason is required; the same supplier invoice number cannot be entered twice while the first is active). Every change is in the audit log. "Download CSV" gives the list to the accountant.
- **VAT return worksheet.** For any period (last or this month or quarter, or custom dates) it shows what goes on the Department of Inland Revenue's online return: zero-rated, exempt and standard-rated supplies (VAT included), output VAT, the input VAT you can claim split into operating, capital and imports, and the VAT payable or credit. It shows the **due date: 21 days after the end of the period**, with days left. Sales come from the till's own records with the till's rules (a discount reduces the VAT in proportion; a return or void takes the amount out on the day it happened). **A day is the shop's local day**, so a sale at 8pm on the last day of a quarter stays in that quarter. A test checks the VAT against the till's own `netOfDiscount` rule.
- **Profit.** Sales before VAT less cost of goods sold, less operating costs by category. Stock you buy is not an expense (it becomes cost of goods sold when it sells); VAT you chose not to claim is a cost.

**The rules it follows**, from the Department's own pages (inlandrevenue.finance.gov.bs, VAT guides and FAQ):

- Return and payment are due within 21 days after the end of the VAT period. Returns are filed online at vat.revenue.gov.bs.
- Input tax may be reclaimed only with the supplier's VAT invoice, or the customs entry for imports. A bill marked "no invoice on file" has its VAT **held back** and shown separately, to be reclaimed on a later return once you hold the document.
- **Cash scheme** (assumed until you change it on the VAT tab): VAT is counted in the period money is paid. **Invoice scheme**: on the bill date. The choice and the filing frequency are saved separately from the shop settings, so saving Settings can never overwrite them. Ask the accountant which scheme the Department has you on.
- Records are kept five years: nothing is ever deleted.

**What it does not do (on purpose, or not yet):**

- It does not file anything and is not tax advice. The worksheet's line names follow the Department's published return worksheet; the **current form in the portal is what counts**.
- **Tax classes (per-item tax).** Every item has a tax class: **Standard** (the shop's tax from first-run setup), **Zero-rated** (charged nothing, reported as zero-rated sales), **Exempt** (charged nothing, reported as exempt sales), or a class you add yourself in Settings > Tax classes, such as "Reduced rate 5%". Set it on the item's Edit screen. The till and the server work it out with the same engine (`js/tax-engine.js`), with tax added to prices or already included in them, and a mixed basket shows each rate on the receipt. Each sale line keeps the class it was charged at, so changing an item later never rewrites old sales. A class that items still use cannot be removed. The VAT worksheet reports standard, each reduced rate, zero-rated and exempt sales on their own lines. **Which items belong in which class is a tax question for your accountant**: the software applies what you set and does not know the rules. Items made before this change keep working: "exempt" stays exempt, everything else is Standard. A refund uses the class and the rates as they are now, so if you change a rate, reprints and later returns of old sales use the new rate.
- **Exempt sales reduce claimable input VAT** (apportionment). The worksheet warns when there are exempt sales but does not work the split out.
- **Layaway cancellation fees** kept are not in the sales figures; the worksheet warns when there are any in the period.
- **Wages and National Insurance, and business licence fees,** are not tracked. Sources disagree on the National Insurance rates and weekly ceiling (6.65% employer / 4.65% employee up to a weekly ceiling of $810, rising to $830 from 1 July 2026, versus older figures), and none was confirmed on the National Insurance Board's own site. Enter them as operating costs for now. Check the rates with the Board before building payroll.
- Watch item: sources say the Department's portal is moving to a single platform ("One Tax Bahamas"). If the return layout changes, update the labels in `server/accounting.js`.

### Stage 5, step B: the loose ends wired up, and customer accounts

**Receiving a delivery now makes the supplier bill.** On *Stock > Receive*, "Create the supplier bill with this delivery" (ticked by default) adds a bill to the purchase ledger in the same all-or-nothing step: the lines at cost, plus any freight, plus the VAT on the invoice, optionally marked paid today (Cash, Card, Cheque or Transfer). The bill carries the delivery's number, the delivery shows its bill number, and the supplier invoice number you typed stops the same invoice being entered twice. If the bill cannot be saved (for example that supplier invoice is already entered) the **delivery is refused and stock does not change**, so stock and the purchase ledger cannot disagree. Untick the box if you already entered the bill by hand. Code: `server/stock.js`, `server/accounting.js`.

**Also wired:** *Accounting > Bills owed* (unpaid bills by supplier, aged 0-30 / 31-60 / 61-90 / 91-120 / over 120 days from the bill date); *VAT return filed* (on the VAT tab, record the date you filed, the Department's confirmation number and the amount paid; it keeps the worksheet figures from that day, one record per period, voided with a reason if wrong; it files nothing); and **loading a single-computer till backup now brings its supplier bills and its filed-return records** across (before, they were left behind). The one failing "test" that was really the backup checker is now `server/check-backup.js`, so `node --test` is clean.

**Customer charge accounts, store credit and price levels.** Code: `server/accounts.js`, `js/customer-accounts.js`; tests: `customer-accounts.test.js`, `customer-accounts-ui.test.js`, `wiring.test.js`.

- **One ledger per customer.** Every movement is a row that is never edited or deleted (a mistake is fixed by another row): *sale on account*, *payment*, *return*, *void*, *store credit*, *credit paid out*, *adjustment*. The balance is the sum. Above zero = what they owe; below zero = **store credit**, used first on the next account sale. Postings happen in the same database transaction as the sale, so the till and the ledger cannot disagree, and two registers charging the same account at once cannot both pass the limit.
- **Opening an account (manager).** Customers > Account > *Account terms*: allow charging, credit limit, payment terms in days. Closing an account that still owes is refused. A customer with no account can still spend store credit they hold. Walk-in cannot have an account.
- **At the register:** after Cash, Card and Split there are now **Cheque**, **Transfer** (both need a reference, printed on the receipt) and **On account** (greyed out unless the picked customer has room; the note shows what they owe against their limit). An account receipt shows the balance after the sale, the due date and a signature line. Account, cheque and transfer sales need the server: they are never queued offline.
- **Taking payments (any signed-in person, Customers > Account > Take payment):** Cash, Card, Cheque or Transfer, with a printed payment receipt. Paying more than is owed asks whether to keep the extra as store credit. Sending the same payment twice saves it once. **Cash payments count in the cash drawer** and in the end-of-day report, cheques and transfers show on their own lines, and sales on account are shown separately from money received.
- **Returns and voids** of an account sale take the money off the account. On any sale to a named customer, a return can be **kept as store credit** instead of refunded; a manager can pay credit out as money (a cash payout comes out of the drawer).
- **Ageing and statements.** Payments are applied to the oldest charges first; a charge is due its customer's terms after the day it was made. *Accounts* (managers) lists who owes what by 1-30 / 31-60 / 61-90 / over 90 days late, and store credit held. A customer's **statement** (opening balance, every line with a running balance, closing balance, ageing) prints on letter paper.
- **Customer history.** *What they bought*: spend after returns and voids, visits, average sale, last visit, most-bought items and recent sales.
- **Price levels (Accounts screen, managers).** Named levels such as *Contractor 15%*, each optionally "never below cost". Put a customer on a level in their account terms; the register then prices their lines at the level price when the customer is picked (a price the cashier typed by hand is left alone), and the audit log's "price changed" flag compares against the level price. The till's formula and the server's are checked against each other by a test. Levels are stored separately from Settings, so saving Settings cannot wipe them.
- **Permissions.** Setting limits and levels, adjusting, paying out credit and the ageing report are manager only; checking a balance, history, statement and taking a payment are open to every signed-in cashier.

**Not done in this step (on purpose):** gift cards; automatic reminder emails or texts for overdue accounts; blocking sales to customers who are overdue (the ageing shows them, the till does not stop the sale); invoice-by-invoice allocation of a payment (payments go to the oldest charges first); VAT on account sales is counted on the day of the sale like every other sale, and the VAT worksheet warns when customers still owe money at the end of the period, because under the cash scheme the VAT on an unpaid account sale may belong to the period it is paid (ask the accountant); layaway still takes Cash and Card only; partial payment of a sale split between account and cash.

### Trying it on two computers (SETUP.bat)

**Quick install for a new store (no restarts).** Double-click `INSTALL-STORE.bat`. On the MAIN computer choose 1: it copies the POS to `C:\\POS`, installs Node.js from the `node-v*.msi` you downloaded (put it in the POS folder or Downloads; it also tries `winget`), loads your Faith Ave backup (it lists the backups it finds, or you can Browse for the file; dragging a file into the window does not work because the window runs as administrator), sets the USB backup place, makes the server start by itself whenever the PC is on (no time limit), starts it, makes the till icon, and prints the addresses in `C:\\POS\\SERVER-INFO.txt`. On each EXTRA register copy the whole folder, double-click `INSTALL-STORE.bat`, choose 2: it finds the main computer by itself, asks which register number this is, and makes the till icon. It is safe to run again. It writes a log whose path it shows at the end. `SETUP.bat` stays for a trial run.

For a trial, double-click `SETUP.bat` and choose **1** on the main computer or **2** on an extra till; `START-HERE.txt` explains it in plain English. Choice 1 checks Node.js (offering to install it), opens the firewall for the shop network, optionally loads the fake demo shop, makes the **POS Server** and **POS Till** desktop shortcuts, starts the server and opens the till. Choice 2 asks for the main computer's address, checks that it answers and makes a **POS Till** shortcut. Nothing is installed on an extra till.

Every computer needs its own Register ID. The till shortcuts open an address ending `?useServer=1&register=REG-02` (REG-01 is the main computer), and the till remembers that ID, so two computers can never share one cash drawer and one set of receipt numbers. For permanent use run `deploy\\install-autostart.bat` on the main PC instead. The batch files could not be run in the build environment (only checked for the usual batch-file mistakes): run them on the main PC first and report any message they show.


### Features brought over from the single-computer till

These came from the newer single-computer version and work in both modes unless noted.

- **Discount presets.** Buttons for 5, 10, 15 and 20% (edit `DISCOUNT_PRESETS` in `app.js`), a $/% switch and Clear. A percentage follows the cart when items change. Cashiers are still limited to 10% (the server checks this when sign-in is on); managers have no limit. A held sale recalled from the server comes back as a dollar amount.
- **Typed quantity.** The quantity in the cart is a box you can type in, with decimals for items that have a "Sold by" unit. Whole-unit items refuse fractions.
- **Next item number.** New Item pre-fills the next free number. Category and unit boxes suggest existing values.
- **Sell by length / weight (Inventory, managers).** Tick items and set their unit in bulk. In server mode each item is saved through the server; items someone else edited are skipped and listed. Receiving a fractional quantity of a whole-unit item asks what it is sold by. Returns allow fractions for measured goods.
- **Customer picker.** Search by name, phone or tax ID, and "+ New customer" adds one and puts it on the sale.
- **Second backup folder (single-computer mode only).** The till asks for a data folder and a different backup folder at start; a manager PIN can skip this for one session. Hidden in server mode, where the server makes its own backups.
- **Cash drawer helper.** The `drawer-helper` folder (see `SETUP.txt` in it) goes on each register PC. Not tested here: it needs Windows and a printer.

Not carried over: the single-computer till's fixed list of rope/pipe item numbers (shop-specific; use the bulk tool instead) and its "no discount limit" rule.

### Setup scripts: icon and address list
- `deploy/icon-helper.ps1` keeps a copy of the POS icon in `%LOCALAPPDATA%\ShopPOS` and the shortcuts point to it, so the desktop icon is never blank, even on a computer that only has `SETUP.bat` and the `deploy` folder.
- Choosing 1 or 3 in `SETUP.bat` on the main computer saves its addresses to `deploy\server-addresses.txt` (169.254.x.x addresses are left out). Choice 2 on an extra till reads that file, shows a numbered list marking which address answers, and offers M to type one instead.
- These Windows scripts were checked by reading them only; run them once on a real extra till.
