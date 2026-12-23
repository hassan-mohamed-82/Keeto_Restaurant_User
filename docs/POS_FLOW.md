# KEETO POS: SIMPLE FLOW

Which API to call, in which order, and what each one does. Requests and responses are in [POS_API_CONTRACT.md](POS_API_CONTRACT.md).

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
| 2 | `GET /bootstrap` | Loads order types, platforms, shifts, cash desks, payment accounts, printers |
| 3 | `GET /menu` | Loads products with POS prices |
| 4 | `POST /shifts/start` | Cashier chooses the shift and the cash desk, and enters the opening cash. **This also opens the session.** It can start early, by the shift's `maxStartTime` minutes (30, 60…) |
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
| 5 | `PATCH /orders/:id/status` | `ready`, then `completed` when the customer takes it |

**The customer needs to wait?** `POST /carts/:id/hold` saves the cart and frees the screen. Later, `GET /carts/held` shows the waiting carts, `GET /carts/:id` opens one, and the cashier continues from step 2 or 4 on any terminal.

## 5. Takeaway from a platform (Talabat)

Same as takeaway, with two differences:

1. `POST /carts` includes `groupModuleId`, so products and variations use the platform price.
2. If the platform has `due` on, `POST /carts/:id/checkout` has no payments. The order is saved as `due`, and the admin sees it in `GET /group-modules/:id/due`.

## 6. Delivery

```
find customer → cart with address → checkout → kitchen → ready → driver → delivered → collect cash → completed
```

| **Step** | **Call** | **What it does** |
|---|---|---|
| 1 | `GET /customers` | Finds the customer by phone |
| 2 | `POST /customers` or `PUT /customers/:id` | Adds a new customer with addresses, or updates an old one |
| 3 | `POST /carts` | Sends customer, address and items. The total includes the delivery fee |
| 4 | `POST /carts/:id/checkout` | Creates the order. Payment can wait (cash on delivery) |
| 5 | `PATCH /orders/:id/status` | `ready` when the kitchen finishes |
| 6 | `POST /orders/:id/assign` | Gives the order to a driver |
| 7 | `POST /orders/:id/collect-cash` | Driver returns the cash. It enters the drawer and the order is completed |

## 7. Dine-in

```
open table → add items → send to kitchen → (more rounds) → print check → pay → table is free
```

| **Step** | **Call** | **What it does** |
|---|---|---|
| 1 | `GET /tables` | Shows free and busy tables |
| 2 | `POST /orders` | Opens the table |
| 3 | `POST /orders/:id/items` | Adds items. Nothing goes to the kitchen yet |
| 4 | `POST /orders/:id/send-to-kitchen` | Prints only the new items. Repeat 3 and 4 for each round |
| 5 | `POST /orders/:id/print-check` | Prints the check |
| 6 | `POST /orders/:id/split` | Optional. Splits the bill |
| 7 | `POST /orders/:id/payments` | Takes the payment. When nothing is left to pay, the table becomes free |

## 8. End of the shift

```
shift time ends → cashier gets a notice → continue  → same shift goes on as overtime, no reminder
                                        → close     → close each session → POST /shifts/close (or logout)
```

The notice is the socket event `shift.ended`, sent once to that cashier. The app opens a dialog with two buttons. Nothing closes by itself. If the cashier was offline, `GET /auth/profile` returns `shift.timeEnded: true`, so show the same dialog.

**Continue:** `POST /shifts/continue` keeps the same shift and sessions open. The extra time is counted as overtime.

**Close:**

| **Step** | **Call** | **What it does** |
|---|---|---|
| 1 | `GET /sessions/:id/summary` | Shows sales and the cash that should be in the drawer |
| 2 | `POST /sessions/:id/close` | Cashier enters the counted cash. The difference is saved. Repeat for each open session. **The shift stays open** |
| 3 | `POST /shifts/close` | **Closes this cashier's shift** and stays logged in, so another shift can start. Other cashiers continue |
| 4 | `POST /auth/logout` | Logs out. It also closes the shift if it is still open |

**Closing a session and closing the shift are different.** Closing a session counts one drawer. Closing the shift adds up all its sessions. It is refused while a session is still open.

