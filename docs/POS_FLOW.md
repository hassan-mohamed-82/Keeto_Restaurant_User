# KEETO POS: SIMPLE FLOW

Which API to call, in which order, and what each one does. Requests and responses are in two files: [POS_API_CONTRACT.md](POS_API_CONTRACT.md) for the cashier's app, and [POS_ADMIN_API_CONTRACT.md](POS_ADMIN_API_CONTRACT.md) for the restaurant admin.

- POS calls start with `/api/pos`.
- Admin calls start with `/api/restaurant`.

## Words used here

| **Word** | **Meaning** |
|---|---|
| Cashier man | The person who logs in |
| POS / cash point | The cash desk (`/cashiers` in the admin panel) |
| Shift | A working period, such as Morning. Many cashiers can work the same shift. Each one starts it after login and closes it at logout |
| Session | One opened cash drawer with its own cash. A cashier can have several open at once, each on a different POS |
| Cart | An order that is not confirmed yet (takeaway and delivery) |
| Round | One group of dine-in items sent to the kitchen together |
| Platform | An outside app such as Talabat (`/group-modules`) |

## 1. Admin setup (once)

| **Step** | **Where** | **What it does** |
|---|---|---|
| 1 | `/cashier-men` | Adds the people who log in to the POS |
| 2 | `/shifts` | Sets shift times and how many minutes early each shift can start |
| 3 | `/cashiers` | Adds each POS, its opening cash and its payment accounts |
| 4 | `/modules` | Opens or closes Dine In, Takeaway and Delivery, in one branch or all branches |
| 5 | `/group-modules` | Adds platforms such as Talabat with their own prices |
| 6 | Products | Chooses if a product is for POS, online or both |

## 2. The whole day

```
Admin setup → Login → Bootstrap + menu → Start shift (opens the session)
                                                          │
                                                     Take orders
                                         (takeaway, delivery, dine-in)
                                                          │
              Logout  ←──────────────────────────  Close session
         (closes the shift)                   (count the cash of each one)
```

## 3. Start of the day

| **Step** | **Call** | **What it does** |
|---|---|---|
| 1 | `POST /auth/login` | Cashier sends `identifier` (phone, userName or email) and password. This does not start the shift |
| 2 | `GET /bootstrap` | Loads order types, platforms, shifts, cash desks, payment accounts and captains. Load it again when the socket sends `bootstrap.updated`, and when the socket reconnects |
| 3 | `GET /menu` | Loads products with POS prices. Load it again when the socket sends `menu.updated`, and when the socket reconnects |
| 4 | `POST /shifts/start` | Cashier chooses the cash desk and enters the opening cash. **The server picks the shift by the time now**, or the cashier sends `shiftId` to choose one whose time is open (`canStart` in `/bootstrap`). It opens the session too. A shift can start early, by its `maxStartTime` minutes (30, 60…). If two shifts fit, the one that starts later is used |
| 5 | `GET /sessions/current` | Lists my open sessions |
| 6 | `POST /sessions/open` | Only to work on another POS too, or to open again after closing a session |

**More than one session open?** Send the `X-Session-Id` header with every payment, so the money goes to the right drawer.

**More than one cashier in the shift?** Each cashier logs in, starts the shift on their own POS. Their cash never mixes.

**Logging in again during the shift?** Login returns the open shift, so step 4 is skipped.

## 4. Takeaway

```
create cart → (print check) → checkout + pay → kitchen → ready → completed
```

| **Step** | **Call** | **What it does** |
|---|---|---|
| 1 | `POST /carts` | Sends the items once. Returns the total |
| 2 | `PUT /carts/:id` | Only if the customer changes something |
| 3 | `POST /carts/:id/print-check` | Optional. Prints the check before payment |
| 4 | `POST /carts/:id/checkout` | Takes the payment, creates the order, prints the kitchen ticket and the receipt |
| 5 | `PATCH /orders/:id/status` | `preparing`, then `ready`, then `completed` when the customer takes it |

**A mistake after payment?** `POST /orders/:id/cancel` stops the order, then `POST /orders/:id/refund` returns the money. A completed order can be refunded too, fully or by item.

**The customer needs to wait?** `POST /carts/:id/hold` saves the cart and frees the screen. Later, `GET /carts/held` shows the waiting carts, `GET /carts/:id` opens one with the items inside it, and the cashier continues from step 2 or 4 on any terminal.

**Cook before payment?** `POST /orders/:id/send-to-kitchen` also takes the id of a cart, active or held, for takeaway and delivery. `GET /carts/held` then shows its `orderStatus` (`preparing`, then `ready`) until it is paid. Checkout later prints only the items the kitchen did not get, and the order keeps the same daily number.

**Changing a cart that is in the kitchen?** New items can be added and sent as another round. A sent item can only be removed or reduced, with `voidReason` and the permission `pos.order.void`. Cancelling the whole cart needs a reason and `pos.order.cancel`.

**The printed paper?** Every item in `printJobs` has a `pdfUrl`: the receipt, the check, the kitchen ticket and the reports as a PDF for an 80 mm printer, in the design of the admin receipt. Kitchen tickets have no prices. It is Arabic unless `lang=en` is added. Call it with the cashier token. The app sends it to the printer itself, using the `printers` list from `/bootstrap`. `printerId` is already the right one when the admin gave each printer a `role`: `kitchen` or `receipt`.

## 5. Takeaway from a platform (Talabat)

Same as takeaway. Every paper shows the platform next to the type, like **TAKEAWAY - Talabat**. Two differences:

1. `POST /carts` includes `groupModuleId`, so products and variations use the platform price.
2. If the platform has `due` on, `POST /carts/:id/checkout` has no payments. The order is saved as `due`, and the admin sees it in `GET /group-modules/:id/due`.

## 6. Delivery

```
find customer → cart with address → checkout → kitchen → driver → out for delivery → delivered → collect cash → completed
```

| **Step** | **Call** | **What it does** |
|---|---|---|
| 1 | `GET /customers` | Finds the customer by phone |
| 2 | `POST /customers` or `PUT /customers/:id` | Adds a new customer with addresses, or updates an old one |
| 3 | `POST /carts` | Sends customer, address and items. The total includes the delivery fee |
| 4 | `POST /carts/:id/checkout` | Creates the order. Payment can wait (cash on delivery) |
| 5 | `PATCH /orders/:id/status` | `preparing`, then `ready` when the kitchen finishes |
| 6 | `GET /delivery-men`, then `POST /orders/:id/assign` | Gives the order to a driver. Many orders at once: `POST /delivery-men/assign-orders` |
| 7 | Driver app, or `PATCH /orders/:id/status` | `out_for_delivery`, then `delivered` |
| 8 | `GET /delivery-men/collect-cash` | Shows the cash each driver still has, order by order |
| 9 | `POST /delivery-men/collect-cash` | Driver returns the cash of one or many orders. It enters the drawer's cash account, and each order becomes paid and completed. For one order with less cash than the total: `POST /orders/:id/collect-cash` with a note |

**Already paid?** Card, wallet or cash at checkout makes the order `paid` at once. It is completed when it is delivered, and never shows in the driver's cash. Skip steps 8 and 9.

**No location for the address?** `GET /delivery/zones` lists the zones, and the address is saved with a `zoneId`.

**The customer refused the order?** `POST /orders/:id/cancel` works until it is delivered, and frees the driver.

## 7. Dine-in

```
open table → add items → send to kitchen → (more rounds) → print check → pay → table is free
```

| **Step** | **Call** | **What it does** |
|---|---|---|
| 1 | `GET /tables` | Shows the hall as the admin drew it, with free and busy tables |
| 2 | `POST /orders` | Opens the table with the number of guests. It can be more than the table's `capacity`. Items are optional here |
| 3 | `POST /orders/:id/items` | Adds items. Nothing goes to the kitchen yet |
| 4 | `POST /orders/:id/send-to-kitchen` | Prints only the new items. Repeat 3 and 4 for each round |
| 5 | `POST /orders/:id/print-check` | Prints the check |
| 6 | `POST /orders/:id/split` | Optional. Splits the bill |
| 7 | `POST /orders/:id/payments` | Takes the payment, all or part. When nothing is left to pay, the table becomes free |

**The hall drawing:** the admin places the tables of each hall once with `PUT /api/restaurant/halls/:id/layout`, and `GET /tables` returns the same drawing in `layout`. When it is `null`, show the tables as a list. When the admin changes it, the POS gets `layout.updated` and calls `GET /tables` again.

**Before the kitchen gets an item,** `PATCH /orders/:id/items/:itemId` changes it, and quantity 0 removes it. **After that,** `POST /orders/:id/items/:itemId/void` takes it off with a reason.

**Guests change place?** `POST /orders/:id/move-table`. The order moves as it is, the old table becomes free and nothing is printed again. The new table must be free.

**Two tables pay together?** `POST /orders/:id/merge` on the order that stays, with `sourceOrderIds`. Its items and guests grow, and the other orders become `merged` with a total of 0. **All the tables stay busy** and `GET /tables` shows them as merged: every one has the same `order` and lists the others in `mergedWith`. They become free together when the order is paid or cancelled. If the guests leave one of them earlier, `POST /orders/:id/release-table` frees it.

**Opened the wrong table?** `POST /orders/:id/cancel` frees it.

**The session ends but guests are still eating?** Close it with `leaveOpenOrders: true`. The next cashier takes the payment.

## 8. End of the shift

```
shift time ends → cashier gets a notice → continue  → same shift goes on as overtime, no reminder
                                        → close     → close each session → POST /shifts/close (or logout)
```

The notice is the socket event `shift.ended`, sent once to that cashier. The same notice goes as a Firebase push, for when the app is closed, if the app sent `fcmToken` at login. The app opens a dialog with two buttons. Nothing closes by itself. If the cashier was offline, `GET /auth/profile` returns `shift.timeEnded: true`, so show the same dialog.

**Continue:** `POST /shifts/continue` keeps the same shift and sessions open. The extra time is counted as overtime.

**Close:**

| **Step** | **Call** | **What it does** |
|---|---|---|
| 1 | `GET /sessions/:id/summary` | Shows sales and the cash that should be in the drawer |
| 2 | `POST /sessions/:id/close` | Cashier enters the counted cash. The answer has `difference` (never negative) and `differenceType`: `over`, `shortage` (عجز) or `balanced`. Repeat for each open session. **The shift stays open** |
| 3 | `POST /shifts/close` | **Closes this cashier's shift** and stays logged in, so another shift can start. Other cashiers continue |
| 4 | `POST /auth/logout` | Logs out. It also closes the shift if it is still open |
| 5 | `GET /reports/day` | The whole day for all cashiers of the branch. Needs `pos.reports.view` |

Steps 1 to 5 also return a report to print in `printJobs`, with a `pdfUrl` in the receipt design. After logout, download it before deleting the token.

**The admin** sees the same business in `/api/restaurant/pos/reports`: `/daily` (sales and money for each day), `/shifts` (each shift with its accounts, cashiers and drawers) and `/products` (what was sold). All take a day or a time range, the order type, the platform and the financial account. Add `/receipt` to any of them (`/daily/receipt`) to get it as a PDF for the receipt printer.

**Closing a session and closing the shift are different.** Closing a session counts one drawer. Closing the shift adds up all its sessions. It is refused while a session is still open.

**Closing the whole shift (admin):** `POST /api/restaurant/shifts/:id/close` closes the shift for the day, after **every** cashier has closed theirs. While anyone is still working it is refused with `CASHIERS_STILL_WORKING` and the list of cashiers. After it, no cashier can start that shift until its next day (`isClosed: true` in `/bootstrap`). It returns the total of the shift and of each cashier.

