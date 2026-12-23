# KEETO POS API CONTRACT (v1.1)

The request and response of every POS endpoint, and what each one does. **Start with [POS_FLOW.md](POS_FLOW.md)** for the order of the calls. The same contract with drawn diagrams is in `pos-api-contract.html`.

**How to read it**

| **Part** | **What it is for** |
|---|---|
| Part 0 | Rules that apply to every call |
| Part 1 | Status rules |
| Part 2 | Admin setup (`/api/restaurant`) |
| Part 3 | POS endpoints (`/api/pos`) |
| Part 4 | Errors and realtime events |
| Part 5 | Decisions and pending items |

## PART 0: GLOBAL RULES

#### 0.1 Base URLs

| **App** | **Base path** |
|---|---|
| Restaurant admin panel | `/api/restaurant` |
| POS (cashier) | `/api/pos` |

#### 0.2 Headers

| **Header** | **Value** | **When** |
|---|---|---|
| `Authorization` | `Bearer <token>` | All endpoints except `/auth/login` |
| `Accept-Language` | `ar`, `en` or `fr` | Optional, for translated names |
| `X-Device-Id` | terminal id | All POS calls |
| `X-Session-Id` | session id | Checkout, dine-in order create, payments, refunds and cash collection, when the cashier has more than one open session |
| `Idempotency-Key` | a new UUID | Checkout, dine-in order create, payments, refunds, cash collection. Repeating the same key never charges twice |

#### 0.3 Response and error format

Examples in this document show only what is inside `data`.

```json
{ "success": true, "data": {} }
```

```json
{
  "success": false,
  "error": { "code": 409, "message": "Table T5 is already occupied", "details": { "reason": "TABLE_OCCUPIED" } }
}
```

The app shows `message` to the cashier and uses `details.reason` in its code. Lists return `{ "data": [], "pagination": { "page": 1, "limit": 20, "totalItems": 134, "totalPages": 7 } }`.

#### 0.4 Rules

- **Money** is text with 2 decimals, such as `"125.50"`. The only exception is `cash` on the POS in the admin panel, which is a number.
- **The server calculates every price.** The app only shows the totals it receives.
- **The backend caches the data, not the app.** Bootstrap and menu are cached on the server and cleared when the admin changes something.
- **Restaurant and branch** come from the token. The POS app never sends them.

## PART 1: STATUS RULES

#### 1.1 Order status

| **From** | **Takeaway** | **Delivery** | **Dine-in** |
|---|---|---|---|
| `open` | — | — | billing, cancelled |
| `billing` | — | — | open (items added), completed (paid), cancelled |
| `accepted` | preparing, cancelled | preparing, cancelled | — |
| `preparing` | ready, cancelled | ready, cancelled | — |
| `ready` | completed (must be paid) | out_for_delivery | — |
| `out_for_delivery` | — | delivered | — |
| `delivered` | — | completed (via collect-cash or prepaid) | — |
| `completed` | refunded | refunded | refunded |

#### 1.2 Cart status

| **Status** | **Meaning** |
|---|---|
| `active` | The cashier is working on it |
| `held` | Saved, the customer is waiting. Any change makes it `active` again |
| `converted` | It became an order |
| `abandoned` | The customer left |
| `expired` | Held longer than the branch limit (12 hours by default) |

#### 1.3 Payment status

`unpaid`, `partial`, `paid`, `due` (the platform will pay), `partially_refunded`, `refunded`.

## PART 2: ADMIN SETUP (`/api/restaurant`)

**Everything in this part is built.** Run `add_pos_cash_accounts.sql`, then `add_pos_admin_setup.sql`, then `add_cashier_login.sql`, then `add_pos_shifts_sessions.sql`, before starting the new code.

### 2.1 Cashiers who log in: `/cashier-men`

Full CRUD: `GET`, `POST`, `GET /:id`, `PUT /:id`, `DELETE /:id`. Also `PATCH /:id/toggle-status`.

```json
{ "name": "Ahmed Ali", "email": "ahmed@example.com", "password": "••••••", "phone": "0100 555 0147", "branchId": "b1…", "status": true }
```

If you don't send a `userName`, the server generates one (example `ahmed4821`).

The cashier logs in with the phone, `userName` or email, so each is **unique across all restaurants**. A repeated value returns 400 with `details.reason`: `PHONE_EXISTS`, `USER_NAME_EXISTS` or `EMAIL_EXISTS`. A `userName` must contain a letter and can't contain `@`. A phone is digits only; spaces and dashes are removed.

### 2.2 Shifts: `/shifts`

Full CRUD plus `PATCH /:id/toggle-status`. The older names `from` and `to` still work.

```json
{ "name": "Morning", "branchId": "b1…", "startTime": "08:00", "endTime": "16:00", "maxStartTime": 30, "status": "active" }
```

`maxStartTime` is how many **minutes before** `startTime` a cashier can start the shift: 30, 60 and so on, up to 720. In this example it can be started from 07:30 until the shift ends. Without it, or with 0, it can be started from 08:00.

### 2.3 POS and its accounts: `/cashiers`

Two keys are new:

| **Key** | **Type** | **Meaning** |
|---|---|---|
| `cash` | number | On create: opening cash. In responses: the cash in this POS now |
| `financialAccountIds` | string[] | The accounts this POS can take payment on. Many are allowed. Same branch only, and each needs a type (card, wallet or bank) |

```json
{ "name": "Front counter", "branchid": "b1…", "cash": 500, "financialAccountIds": ["fa2…", "fa3…"] }
```

The POS's own cash account is created automatically and added to the list. `PUT /cashiers/:id/cash-status` with `{ "enabled": false }` turns cash off. `cash` can't be edited with `PUT`; use the adjust endpoint.

### 2.4 Modules: Dine In, Takeaway, Delivery

| **Endpoint** | **What it does** |
|---|---|
| GET `/modules?branchId=` | Lists the three modules with their status. Without `branchId`: all branches, and the status can also be `mixed` |
| PUT `/modules/:type` | Opens or closes one: `{ "branchId": "b1…", "status": "inactive" }`. For every branch: `{ "allBranches": true, "status": "inactive" }` |

`:type` is `dine_in`, `takeaway` or `delivery`. A closed module disappears from the POS. At least one must stay active.

### 2.5 Platforms: `/group-modules`

Full CRUD. Works with **takeaway only**.

```json
{ "groupName": "Talabat", "percentageType": "increase", "percentage": 15, "icon": "data:image/png;base64,…", "due": true, "status": "active" }
```

| **Key** | **Meaning** |
|---|---|
| `percentageType` | `increase` or `decrease` |
| `percentage` | Changes the price of products and variations. 100.00 with increase 15 becomes 115.00 |
| `due` | `true`: the platform pays the restaurant later. `false`: the order is paid at the POS |

#### GET `/group-modules/:id/due`

Shows the orders from this platform and what it still owes. Totals cover all time. `from`, `to`, `page` and `limit` filter only the order list.

```json
{
  "groupName": "Talabat",
  "totalOrders": 48,
  "totalAmount": "9600.00",
  "totalPaid": "6000.00",
  "totalRemaining": "3600.00",
  "orders": [{ "id": "8c1e…", "orderNumber": "A-052", "totalAmount": "218.50", "paymentStatus": "due" }]
}
```

#### POST `/group-modules/:id/payments`

Records money received from the platform. `totalPaid` goes up and `totalRemaining` goes down. The money is added to the chosen account. More than the remaining amount returns `PAYMENT_EXCEEDS_DUE`.

Platforms belong to the whole restaurant: a user limited to one branch can only see the list. Staff need the new `groupModules` permission.

```json
{ "amount": "6000.00", "financialAccountId": "fa4…", "reference": "TRX-90112", "note": "December, first half" }
```

### 2.6 Product: POS, online or both

In the product API: `channel` is `"pos"`, `"online"` or `"all"`. The admin panel only needs to show the option.

### 2.7 Money and reports

| **Endpoint** | **What it does** |
|---|---|
| POST `/FinancialAccount/transfer` | Moves money between accounts, such as POS to branch safe |
| POST `/FinancialAccount/:id/adjust` | Corrects a balance after counting |
| GET `/FinancialAccount/transactions` | Lists every money movement |
| GET `/report/cash` | Cash by restaurant, branch, POS and account |

## PART 3: POS ENDPOINTS (`/api/pos`)

**Built:** Auth, `/bootstrap`, Shift and Sessions (3.1 to 3.4, without `/menu`). The other endpoints in this part are new.

### 3.0 Shared objects

**Cart object**

```json
{
  "id": "ct1…",
  "label": "H-07",
  "version": 1,
  "status": "active",
  "orderType": "takeaway",
  "groupModuleId": null,
  "customer": null,
  "addressId": null,
  "couponCode": "WELCOME10",
  "items": [
    {
      "id": "ci1…",
      "foodId": "f2a9…",
      "name": "Chicken shawarma",
      "quantity": 2,
      "unitPrice": "115.00",
      "lineTotal": "230.00",
      "variations": [ { "variationId": "v1…", "optionIds": [ "o3…" ] } ],
      "addons": [ { "addonId": "ad7…", "quantity": 1 } ],
      "note": "No onion"
    }
  ],
  "subtotal": "230.00",
  "discountAmount": "23.00",
  "serviceCharge": "0.00",
  "deliveryFee": "0.00",
  "taxAmount": "28.98",
  "includedTaxAmount": "0.00",
  "totalAmount": "235.98",
  "expiresAt": "2026-12-14T22:00:00Z",
  "updatedAt": "2026-12-14T10:03:40Z"
}
```

**Order object**

```json
{
  "id": "8c1e…",
  "orderNumber": "A-041",
  "dailyOrderNumber": 41,
  "orderType": "takeaway",
  "orderSource": "pos",
  "status": "accepted",
  "paymentStatus": "paid",
  "sessionId": "s19…",
  "cashierManId": "cm2…",
  "groupModuleId": null,
  "customer": { "id": "u77…", "name": "Mona Adel", "phone": "0100 555 0123" },
  "items": [
    {
      "id": "oi1…",
      "foodId": "f2a9…",
      "name": "Chicken shawarma",
      "quantity": 2,
      "unitPrice": "115.00",
      "lineTotal": "230.00",
      "round": 1,
      "sentAt": "2026-12-14T10:02:11Z",
      "voidedQuantity": 0
    }
  ],
  "subtotal": "230.00",
  "discountAmount": "23.00",
  "serviceCharge": "0.00",
  "deliveryFee": "0.00",
  "taxAmount": "28.98",
  "includedTaxAmount": "0.00",
  "totalAmount": "235.98",
  "paidAmount": "235.98",
  "balance": "0.00",
  "payments": [
    {
      "id": "p1…",
      "financialAccountId": "fa1…",
      "accountName": "Cash - Front counter",
      "type": "cash",
      "amount": "235.98",
      "tendered": "250.00",
      "change": "14.02"
    }
  ],
  "createdAt": "2026-12-14T10:02:10Z"
}
```

### 3.1 Auth

Cashiers log in with one identifier: phone, userName or email. Login does not start the shift; POST /shifts/start does. Logout closes it.

#### POST `/auth/login`

**Log in.** identifier is the phone, the userName or the email; each belongs to one cashier only, across all restaurants. This does not start a shift. shift is null when the cashier has none open; otherwise it is the open shift, and the app continues it.

Request:

```json
{ "identifier": "ahmed4821", "password": "••••••", "fcmToken": "fcm…" }
```

Response `data`:

```json
{
  "token": "eyJhbGci…",
  "user": {
    "id": "cm2…",
    "name": "Ahmed",
    "userName": "ahmed4821",
    "phone": "0100 555 0147",
    "type": "cashier",
    "permissions": [ "pos.order.void" ]
  },
  "restaurant": { "restaurantId": "r1…", "name": "Keeto Grill" },
  "branch": { "branchId": "b1…", "name": "Nasr City", "nameAr": "مدينة نصر" },
  "shift": null
}
```

Errors: 401 Invalid Credentials, 401 account or restaurant inactive.

#### GET `/auth/profile`

**Current user, shift and open sessions.** Used on app start to restore the screen. When shift.timeEnded is true, show the close or continue dialog: it covers a cashier who was offline when the socket event was sent.

Response `data`:

```json
{
  "user": {
    "id": "cm2…",
    "name": "Ahmed",
    "userName": "ahmed4821",
    "phone": "01005550147",
    "email": "ahmed@example.com",
    "type": "cashier",
    "permissions": [ "…" ]
  },
  "restaurant": { "restaurantId": "r1…", "name": "Keeto Grill" },
  "branch": { "branchId": "b1…", "name": "Nasr City" },
  "shift": {
    "cashierShiftId": "cs8…",
    "shiftId": "sh1…",
    "name": "Morning",
    "status": "open",
    "startedAt": "2026-12-14T06:00:00Z",
    "expectedEndAt": "2026-12-14T14:00:00Z",
    "endedAt": null,
    "timeEnded": false,
    "continued": false,
    "overtimeMinutes": 0
  },
  "openSessions": [
    {
      "id": "s19…",
      "number": "S-0142",
      "status": "open",
      "cashPointId": "c1…",
      "cashPointName": "Front counter",
      "cashierShiftId": "cs8…",
      "openingCash": "500.00",
      "openedAt": "2026-12-14T06:01:00Z"
    }
  ]
}
```

#### POST `/auth/logout`

**Log out and close the shift.** Closes the shift if one is open, with the same rules and totals as /shifts/close, and removes the FCM token. The app must delete its token. If no shift was started, shift is null. Order totals and the Z report slip are added with orders and printing.

Response `data`:

```json
{
  "shift": {
    "cashierShiftId": "cs8…",
    "name": "Morning",
    "status": "closed",
    "endedAt": "2026-12-14T14:10:00Z",
    "overtimeMinutes": 10,
    "sessionsCount": 2,
    "cashDifference": "-15.00"
  }
}
```

Errors: `409 SESSION_STILL_OPEN`.

### 3.2 Bootstrap

Branch setup and menu. The backend caches both, so these calls are fast and the app keeps no copy.

#### GET `/bootstrap`

**Load branch setup.** Order types, platforms, shifts, and cash points with their accounts. Only active platforms and accounts are returned. canStart tells whether a shift can be started now. Currency, tax and service charge, printers, captains, cancel reasons and notes are added with orders.

Response `data`:

```json
{
  "branch": { "id": "b1…", "name": "Nasr City", "timezone": "Africa/Cairo" },
  "settings": {
    "orderTypes": {
      "takeaway": { "enabled": true },
      "delivery": { "enabled": true },
      "dine_in": { "enabled": true }
    }
  },
  "cashPoints": [
    {
      "id": "c1…",
      "name": "Front counter",
      "financialAccountIds": [ "fa1…", "fa2…", "fa3…" ],
      "inUse": false
    }
  ],
  "groupModules": [
    {
      "id": "gm1…",
      "groupName": "Talabat",
      "icon": "https://…/talabat.png",
      "percentageType": "increase",
      "percentage": 15,
      "due": true
    }
  ],
  "financialAccounts": [
    {
      "id": "fa1…",
      "name": "Cash - Front counter",
      "type": "cash",
      "requiresReference": false
    },
    { "id": "fa2…", "name": "CIB card machine", "type": "card", "requiresReference": true },
    { "id": "fa3…", "name": "Vodafone Cash", "type": "wallet", "requiresReference": true }
  ],
  "shifts": [
    {
      "id": "sh1…",
      "name": "Morning",
      "startTime": "08:00",
      "endTime": "16:00",
      "maxStartTime": 30,
      "canStart": true
    }
  ]
}
```

#### GET `/menu`

**Load POS menu.** Products marked pos or all, with POS prices, variations, add-ons, offers and availability. Pass groupModuleId to get the platform prices. Ask again when the menu.updated event arrives.

| **Query** | **Type** | **Notes** |
|---|---|---|
| `groupModuleId` | uuid | Optional. Prices for this platform |
| `lang` | ar\|en\|fr | Optional, else Accept-Language |

Response `data`:

```json
{
  "version": "2026-12-14T09:10:00Z",
  "categories": [ { "id": "cat3…", "name": "Grill", "sort": 1 } ],
  "foods": [
    {
      "id": "f2a9…",
      "categoryId": "cat3…",
      "name": "Chicken shawarma",
      "price": "95.00",
      "soldBy": "unit",
      "available": true,
      "variations": [
        {
          "id": "v1…",
          "name": "Size",
          "required": true,
          "multi": false,
          "options": [ { "id": "o3…", "name": "Large", "price": "20.00" } ]
        }
      ],
      "addons": [ { "id": "ad7…", "name": "Extra garlic", "price": "10.00" } ],
      "noteGroupIds": [ "ng1…" ],
      "offer": null
    }
  ]
}
```

### 3.3 Shift

Many cashiers can work the same shift. Each one starts it for themselves, has their own sessions and cash, and closes it at logout without affecting the others.

#### POST `/shifts/start`

**Start the shift and open the first session.** The cashier chooses one of the shifts from bootstrap. Allowed from maxStartTime minutes before startTime, until endTime. Starting early does not change the end time. It also opens the drawer session in the same call. cashPointId can be left out when the branch has only one active POS. openingCash is the counted cash; left out, it is the cash the POS holds now. If the session can not open, the shift does not start.

Request:

```json
{ "shiftId": "sh1…", "cashPointId": "c1…", "openingCash": "500.00" }
```

Response `data`:

```json
{
  "cashierShiftId": "cs8…",
  "shiftId": "sh1…",
  "name": "Morning",
  "status": "open",
  "startedAt": "2026-12-14T06:00:00Z",
  "expectedEndAt": "2026-12-14T14:00:00Z",
  "endedAt": null,
  "timeEnded": false,
  "continued": false,
  "overtimeMinutes": 0,
  "session": {
    "id": "s19…",
    "number": "S-0142",
    "status": "open",
    "cashPointId": "c1…",
    "cashPointName": "Front counter",
    "cashierShiftId": "cs8…",
    "openingCash": "500.00",
    "openingDifference": "0.00",
    "openedAt": "2026-12-14T06:00:00Z"
  }
}
```

Errors: `403 SHIFT_NOT_AVAILABLE`, `409 SHIFT_ALREADY_STARTED` (returns the open shift), `400 CASH_POINT_REQUIRED` (lists them), `409 CASH_POINT_IN_USE`, `409 CASH_POINT_INACTIVE`, `409 ACCOUNT_SHARED`.

#### POST `/shifts/continue`

**Continue the same shift (overtime).** The answer "Continue" in the shift.ended dialog. The same shift and its sessions stay open, and the extra time is counted in overtimeMinutes. There is no reminder after it. No body.

Response `data`:

```json
{
  "cashierShiftId": "cs8…",
  "shiftId": "sh1…",
  "name": "Morning",
  "status": "open",
  "startedAt": "2026-12-14T06:00:00Z",
  "expectedEndAt": "2026-12-14T14:00:00Z",
  "endedAt": null,
  "timeEnded": false,
  "continued": true,
  "overtimeMinutes": 3
}
```

Errors: `409 SHIFT_NOT_STARTED`, `409 SHIFT_TIME_NOT_ENDED`.

#### POST `/shifts/close`

**Close the shift, stay logged in.** The answer "Close shift" in the dialog. Close every open session first. After it, the cashier can start another shift without logging in again. No body.

Response `data`:

```json
{
  "cashierShiftId": "cs8…",
  "name": "Morning",
  "status": "closed",
  "endedAt": "2026-12-14T14:10:00Z",
  "overtimeMinutes": 10,
  "sessionsCount": 2,
  "cashDifference": "-15.00"
}
```

Errors: `409 SHIFT_NOT_STARTED`, `409 SESSION_STILL_OPEN` (lists them).

### 3.4 Sessions

A session is one cashier on one cash point (one drawer) with its own cash count. A cashier can have several open at once, each on a different cash point. Two cashiers never share an open drawer, so cash never mixes. Closing a session does not close the shift; logout does.

#### GET `/sessions/current`

**Get my open sessions.** Returns a list. It is empty when no session is open.

Response `data`:

```json
[
  {
    "id": "s19…",
    "number": "S-0142",
    "status": "open",
    "cashPointId": "c1…",
    "cashPointName": "Front counter",
    "cashierShiftId": "cs8…",
    "openingCash": "500.00",
    "openedAt": "2026-12-14T08:01:00Z"
  },
  {
    "id": "s20…",
    "number": "S-0143",
    "status": "open",
    "cashPointId": "c2…",
    "cashPointName": "Second floor",
    "cashierShiftId": "cs8…",
    "openingCash": "300.00",
    "openedAt": "2026-12-14T10:15:00Z"
  }
]
```

#### POST `/sessions/open`

**Open another session.** Not needed for the first one: /shifts/start opens it. Use it for a second POS, or after closing a session in the same shift. Belongs to the shift the cashier started. Can be called again while another session is open, with a different cash point. If the counted opening cash differs from the POS account, the difference is saved in openingDifference and in the ledger.

Request:

```json
{ "cashPointId": "c1…", "openingCash": "500.00" }
```

Response `data`:

```json
{
  "id": "s19…",
  "number": "S-0142",
  "status": "open",
  "cashPointId": "c1…",
  "cashPointName": "Front counter",
  "cashierShiftId": "cs8…",
  "openingCash": "500.00",
  "openingDifference": "0.00",
  "openedAt": "2026-12-14T06:01:00Z"
}
```

Errors: `409 SHIFT_NOT_STARTED`, `409 CASH_POINT_IN_USE`, `409 CASH_POINT_INACTIVE`, `409 ACCOUNT_SHARED`.

#### POST `/sessions/:id/cash-movements`

**Cash in or out of the drawer.** Moves money in or out of the POS cash account and is written to the financial_transactions ledger with the session id.

Permission: `pos.drawer.cash_movement`

Request:

```json
{ "type": "out", "amount": "150.00", "reason": "Bought ice" }
```

Response `data`:

```json
{
  "id": "cmv1…",
  "type": "out",
  "amount": "150.00",
  "reason": "Bought ice",
  "cashNow": "350.00"
}
```

Errors: `403 PERMISSION_DENIED`, `409 SESSION_NOT_OPEN`, `409 INSUFFICIENT_BALANCE`.

#### GET `/sessions/:id/summary`

**X report (mid-shift).** Live cash totals. Does not close anything. other is what the admin moved on this drawer during the session (expenses, transfers, adjustments). Sales by order type and by account are added with orders.

Response `data`:

```json
{
  "id": "s19…",
  "number": "S-0142",
  "status": "open",
  "cashPointName": "Front counter",
  "openingCash": "500.00",
  "cash": {
    "cashAccountId": "fa1…",
    "opening": "500.00",
    "openingDifference": "0.00",
    "cashSales": "8880.00",
    "deliveryCashCollected": "220.00",
    "cashIn": "0.00",
    "cashOut": "150.00",
    "refunds": "0.00",
    "other": "0.00",
    "expected": "9450.00"
  },
  "countedCash": null,
  "difference": null,
  "closedAt": null
}
```

#### POST `/sessions/:id/close`

**Close with a cash count.** Compares the counted cash with the POS cash account and saves the difference in the ledger. The cash stays in the drawer for the next session. The shift stays open. Checks for open orders and uncollected delivery cash are added with orders.

Request:

```json
{ "countedCash": "9435.00", "note": "15 short, checked twice" }
```

Response `data`:

```json
{
  "id": "s19…",
  "number": "S-0142",
  "status": "closed",
  "expectedCash": "9450.00",
  "countedCash": "9435.00",
  "difference": "-15.00",
  "note": "15 short, checked twice",
  "closedAt": "2026-12-14T14:05:00Z"
}
```

Errors: `409 SESSION_NOT_OPEN`.

### 3.5 Customers

Phone-first lookup for delivery, and optional for takeaway and dine-in. Create and update take the addresses in the same call.

#### GET `/customers`

**Search by phone or name.**

| **Query** | **Type** | **Notes** |
|---|---|---|
| `phone` | string | At least 4 digits, prefix match |
| `search` | string | Name |
| `page, limit` | int | Default 1, 20 |

Response `data`:

```json
{
  "data": [
    {
      "id": "u77…",
      "name": "Mona Adel",
      "phone": "0100 555 0123",
      "ordersCount": 12,
      "lastOrderAt": "2026-12-01T19:20:00Z",
      "points": 340
    }
  ],
  "pagination": { "page": 1, "limit": 20, "totalItems": 1, "totalPages": 1 }
}
```

#### POST `/customers`

**Create a customer with addresses.** addresses is optional and can hold several. The server creates each address id and checks the zone. 409 returns the existing customer id in details so the app can select it.

Request:

```json
{
  "name": "Mona Adel",
  "phone": "0100 555 0123",
  "addresses": [
    {
      "title": "Home",
      "street": "Abbas El Akkad",
      "number": "12",
      "floor": "3",
      "lat": 30.06,
      "lng": 31.34,
      "zoneId": "z4…"
    }
  ]
}
```

Response `data`:

```json
{
  "id": "u77…",
  "name": "Mona Adel",
  "phone": "0100 555 0123",
  "addresses": [
    {
      "id": "ad1…",
      "title": "Home",
      "street": "Abbas El Akkad",
      "number": "12",
      "floor": "3",
      "lat": 30.06,
      "lng": 31.34,
      "zoneId": "z4…"
    }
  ]
}
```

Errors: `409 PHONE_EXISTS`, `422 OUT_OF_ZONE`.

#### PUT `/customers/:id`

**Update a customer.** Send only what changes. An address with an id is updated; one without an id is added. Addresses you leave out stay as they are.

Request:

```json
{
  "name": "Mona Adel",
  "phone": "0100 555 0124",
  "addresses": [
    { "id": "ad1…", "floor": "4" },
    {
      "title": "Work",
      "street": "Makram Ebeid",
      "number": "40",
      "lat": 30.07,
      "lng": 31.35,
      "zoneId": "z4…"
    }
  ]
}
```

Response `data`:

```json
{
  "id": "u77…",
  "name": "Mona Adel",
  "phone": "0100 555 0124",
  "addresses": [ { "id": "ad1…", "title": "Home", "floor": "4" }, { "id": "ad2…", "title": "Work" } ]
}
```

Errors: 404 customer not found, `409 PHONE_EXISTS`, `422 OUT_OF_ZONE`.

#### GET `/customers/:id/addresses`

**List saved addresses.**

Response `data`:

```json
[
  {
    "id": "ad1…",
    "title": "Home",
    "street": "Abbas El Akkad",
    "number": "12",
    "floor": "3",
    "lat": 30.06,
    "lng": 31.34,
    "zoneId": "z4…"
  }
]
```

#### POST `/delivery/quote`

**Check zone and delivery fee.** Reuses the zone helper and restaurant zone delivery fees.

Request:

```json
{ "addressId": "ad2…" }
```

Response `data`:

```json
{ "deliverable": true, "zoneId": "z4…", "deliveryFee": "25.00", "estimatedMinutes": 40 }
```

Errors: `422 OUT_OF_ZONE`.

### 3.6 Carts

Takeaway and delivery carts are saved on the server. A normal order is two calls: create the cart with its items, then check out. One PUT covers every change, and each answer returns the full cart with new totals.

#### POST `/carts`

**Create a cart with its items.** Send everything you already know. Only orderType is required. groupModuleId (takeaway only) applies the platform prices.

Request:

```json
{
  "orderType": "takeaway",
  "groupModuleId": null,
  "customerId": null,
  "addressId": null,
  "couponCode": "WELCOME10",
  "items": [
    {
      "foodId": "f2a9…",
      "quantity": 2,
      "variations": [ { "variationId": "v1…", "optionIds": [ "o3…" ] } ],
      "addons": [ { "addonId": "ad7…", "quantity": 1 } ],
      "noteItemIds": [ "n4…" ],
      "note": "No onion"
    }
  ]
}
```

Response `data` is the **Cart object** (section 3.0).

Errors: `409 SESSION_NOT_OPEN`, `409 MODULE_INACTIVE`, `422 FOOD_UNAVAILABLE`, `422 COUPON_INVALID`, `422 OUT_OF_ZONE`.

#### PUT `/carts/:id`

**Change anything in the cart.** Add, change or remove items, or set the customer, address, coupon, order type or platform. Fields you leave out stay the same. items, when sent, is the full list: a line with an id is kept or changed, a line without an id is new, and a missing line is removed. Changing a held cart makes it active again.

Request:

```json
{
  "version": 1,
  "items": [ { "id": "ci1…", "quantity": 3 }, { "foodId": "f9b2…", "quantity": 1 } ]
}
```

Response `data` is the **Cart object** (section 3.0), with:

```json
{ "version": 2, "items": [ "… full list …" ], "totalAmount": "401.40" }
```

Errors: `409 CART_CHANGED` (returns the latest cart), `409 CART_CONVERTED`, `409 CART_NOT_ACTIVE`, `422 FOOD_UNAVAILABLE`, `422 COUPON_INVALID`, `422 OUT_OF_ZONE`.

#### GET `/carts/held`

**List held carts.** All held carts of the branch, newest first. Every terminal sees the same list.

| **Query** | **Type** | **Notes** |
|---|---|---|
| `search` | string | Label, customer name or phone |
| `page, limit` | int | Default 1, 20 |

Response `data`:

```json
{
  "data": [
    {
      "id": "ct1…",
      "label": "H-07",
      "holdLabel": "Blue shirt",
      "orderType": "takeaway",
      "itemsCount": 3,
      "totalAmount": "235.98",
      "heldAt": "2026-12-14T10:05:00Z",
      "heldBy": "Ahmed"
    }
  ],
  "pagination": { "page": 1, "limit": 20, "totalItems": 1, "totalPages": 1 }
}
```

#### GET `/carts/:id`

**Open a cart.** Used to open a held cart. Prices are checked again, and warnings say what changed.

Response `data` is the **Cart object** (section 3.0), with:

```json
{
  "status": "held",
  "warnings": [
    {
      "itemId": "ci1…",
      "reason": "PRICE_CHANGED",
      "oldUnitPrice": "110.00",
      "newUnitPrice": "115.00"
    }
  ]
}
```

#### POST `/carts/:id/hold`

**Hold the cart.** The customer steps aside. holdLabel describes them.

Request:

```json
{ "holdLabel": "Blue shirt" }
```

Response `data`:

```json
{ "id": "ct1…", "label": "H-07", "status": "held", "heldAt": "2026-12-14T10:05:00Z" }
```

Errors: `409 CART_EMPTY`.

#### POST `/carts/:id/print-check`

**Print the check before payment.** Optional. For takeaway or delivery customers who want to see the bill first. Changes nothing in the cart.

Response `data`:

```json
{ "printJobs": [ { "type": "check", "printerId": "pr2…" } ] }
```

Errors: `409 CART_EMPTY`.

#### POST `/carts/:id/checkout`

**Turn the cart into an order.** Header Idempotency-Key required. Works on active and held carts. Creates the order, sends it to the kitchen and returns the kitchen ticket and receipt. Takeaway sends payments here. Payments are left out for cash on delivery and for a platform with due on.

Request:

```json
{
  "expectedTotal": "235.98",
  "payments": [ { "financialAccountId": "fa1…", "amount": "235.98", "tendered": "250.00" } ]
}
```

Response `data`:

```json
{
  "cartId": "ct1…",
  "order": "… Order object …",
  "change": "14.02",
  "printJobs": [
    { "id": "pj1…", "printerId": "pr1…", "type": "kitchen", "round": 1 },
    { "id": "pj2…", "printerId": "pr2…", "type": "receipt" }
  ]
}
```

Errors: `409 SESSION_NOT_OPEN`, `422 SESSION_REQUIRED`, `409 PRICE_CHANGED` (expectedTotal differs), `409 CART_EMPTY`, `409 CART_CONVERTED`, `422 PAYMENT_REQUIRED`, `422 ACCOUNT_NOT_IN_POS`, `422 OUT_OF_ZONE`, `409 IDEMPOTENCY_CONFLICT`.

#### DELETE `/carts/:id`

**Abandon a cart.** The customer left. The cart is marked abandoned and kept for the record.

Request:

```json
{ "reason": "Customer left" }
```

Response `data`:

```json
{ "id": "ct1…", "status": "abandoned" }
```

### 3.7 Orders

One order model for all three types. Takeaway and delivery orders come from cart checkout; dine-in orders are opened here.

#### POST `/orders`

**Open a dine-in order.** Header Idempotency-Key required. Dine-in only: the open order is the table's cart. Takeaway and delivery orders are created by POST /carts/:id/checkout. Items are optional here and stay unsent until send-to-kitchen.

Request:

```json
{
  "orderType": "dine_in",
  "tableId": "t5…",
  "guests": 3,
  "captainId": "cp1…",
  "customerId": null,
  "items": [
    {
      "foodId": "f2a9…",
      "quantity": 2,
      "variations": [ { "variationId": "v1…", "optionIds": [ "o3…" ] } ],
      "addons": [ { "addonId": "ad7…", "quantity": 1 } ],
      "noteItemIds": [ "n4…" ],
      "note": "No onion"
    }
  ],
  "note": ""
}
```

Response `data` is the **Order object** (section 3.0), with:

```json
{
  "orderNumber": "T-019",
  "orderType": "dine_in",
  "status": "open",
  "paymentStatus": "unpaid",
  "paidAmount": "0.00",
  "balance": "235.98",
  "payments": [],
  "tableId": "t5…",
  "guests": 3
}
```

Errors: `409 SESSION_NOT_OPEN`, `422 SESSION_REQUIRED`, `409 TABLE_OCCUPIED`, `409 IDEMPOTENCY_CONFLICT`.

#### GET `/orders`

**List orders.** Includes online orders for the branch when source=all, so the cashier can accept them.

| **Query** | **Type** | **Notes** |
|---|---|---|
| `status` | csv | e.g. accepted,preparing |
| `orderType` | enum | takeaway\|delivery\|dine_in |
| `source` | enum | pos\|online\|all, default all |
| `sessionId` | uuid | Orders of one session |
| `tableId` | uuid |  |
| `groupModuleId` | uuid | Orders of one platform |
| `search` | string | Order number or phone |
| `from, to` | date |  |
| `page, limit` | int | Default 1, 20 |

Response `data`:

```json
{
  "data": [
    {
      "id": "8c1e…",
      "orderNumber": "A-041",
      "orderType": "takeaway",
      "status": "ready",
      "paymentStatus": "paid",
      "totalAmount": "235.98",
      "customerName": "Mona Adel",
      "createdAt": "2026-12-14T10:02:10Z"
    }
  ],
  "pagination": { "page": 1, "limit": 20, "totalItems": 84, "totalPages": 5 }
}
```

#### GET `/orders/:id`

**Order details.**

Response `data` is the **Order object** (section 3.0).

#### POST `/orders/:id/items`

**Add items (new round).** Allowed while the order is open or billing (billing goes back to open). New items stay unsent until send-to-kitchen.

Request:

```json
{
  "items": [
    {
      "foodId": "f2a9…",
      "quantity": 2,
      "variations": [ { "variationId": "v1…", "optionIds": [ "o3…" ] } ],
      "addons": [ { "addonId": "ad7…", "quantity": 1 } ],
      "noteItemIds": [ "n4…" ],
      "note": "No onion"
    }
  ]
}
```

Response `data`:

```json
{
  "addedItemIds": [ "oi9…" ],
  "subtotal": "230.00",
  "discountAmount": "23.00",
  "serviceCharge": "0.00",
  "deliveryFee": "0.00",
  "taxAmount": "28.98",
  "includedTaxAmount": "0.00",
  "totalAmount": "235.98"
}
```

#### PATCH `/orders/:id/items/:itemId`

**Change an unsent item.**

Request:

```json
{ "quantity": 1, "note": "Well done" }
```

Response `data`:

```json
{ "id": "oi9…", "quantity": 1 }
```

Errors: `409 ITEM_ALREADY_SENT` (use void).

#### POST `/orders/:id/items/:itemId/void`

**Void a sent item.** Prints a void ticket to the same kitchen printer and logs who did it.

Permission: `pos.order.void`

Request:

```json
{ "quantity": 1, "reason": "Wrong item" }
```

Response `data`:

```json
{
  "voidedQuantity": 1,
  "subtotal": "230.00",
  "discountAmount": "23.00",
  "serviceCharge": "0.00",
  "deliveryFee": "0.00",
  "taxAmount": "28.98",
  "includedTaxAmount": "0.00",
  "totalAmount": "235.98",
  "printJobs": [ { "type": "void", "printerId": "pr1…" } ]
}
```

#### POST `/orders/:id/send-to-kitchen`

**Send unsent items.** Stamps sentAt and round on unsent items and returns one print job per kitchen printer, routed by category.

Response `data`:

```json
{
  "round": 2,
  "items": [ { "id": "oi9…", "name": "Mixed grill", "quantity": 1 } ],
  "printJobs": [ { "id": "pj3…", "printerId": "pr1…", "type": "kitchen", "round": 2 } ]
}
```

Errors: `409 NOTHING_TO_SEND`.

#### PATCH `/orders/:id/status`

**Move order status.** Only transitions in the status table are accepted.

Request:

```json
{ "status": "ready" }
```

Response `data`:

```json
{ "id": "8c1e…", "status": "ready" }
```

Errors: `409 INVALID_TRANSITION`, `409 NOT_PAID` (completed on unpaid order).

#### POST `/orders/:id/discount`

**Manual discount.** Before any payment. Replaces a previous manual discount. Max percent from settings.

Permission: `pos.discount.manual`

Request:

```json
{ "type": "percentage", "value": "10.00", "reason": "Regular customer" }
```

Response `data`:

```json
{
  "subtotal": "230.00",
  "discountAmount": "23.00",
  "serviceCharge": "0.00",
  "deliveryFee": "0.00",
  "taxAmount": "28.98",
  "includedTaxAmount": "0.00",
  "totalAmount": "235.98"
}
```

Errors: `409 ALREADY_PAID`, `422 DISCOUNT_LIMIT`.

#### POST `/orders/:id/cancel`

**Cancel an order.** Frees the table. If money was taken, the response says a refund is due.

Permission: `pos.order.cancel`

Request:

```json
{ "reasonId": "rs1…", "reason": "Customer left" }
```

Response `data`:

```json
{ "status": "cancelled", "refundDue": "0.00", "printJobs": [ { "type": "void" } ] }
```

#### POST `/orders/:id/refund`

**Refund a completed order.** Header Idempotency-Key required. Full amount or selected items. The refund comes out of the chosen financial account; a cash refund also comes out of the drawer of the chosen session.

Permission: `pos.order.refund`

Request:

```json
{
  "items": [ { "orderItemId": "oi1…", "quantity": 1 } ],
  "financialAccountId": "fa1…",
  "reason": "Cold food"
}
```

Response `data`:

```json
{ "refundId": "rf1…", "amount": "115.00", "paymentStatus": "partially_refunded" }
```

Errors: `409 SESSION_NOT_OPEN`, `422 SESSION_REQUIRED`.

### 3.8 Payments

Split tender and split checks. The server moves the order when the balance reaches zero.

#### POST `/orders/:id/payments`

**Take payment.** Header Idempotency-Key required. Each payment names a financial account linked to this POS. A cash account may take more than the balance and returns change; card, wallet and bank accounts may not, and need a reference. Each payment adds to its account balance. Pass checkId to pay one check of a split.

Request:

```json
{
  "checkId": null,
  "payments": [
    { "financialAccountId": "fa1…", "amount": "200.00", "tendered": "200.00" },
    { "financialAccountId": "fa2…", "amount": "35.98", "reference": "TRX-88123" }
  ]
}
```

Response `data`:

```json
{
  "paymentStatus": "paid",
  "paidAmount": "235.98",
  "balance": "0.00",
  "change": "0.00",
  "status": "completed",
  "tableFreed": true,
  "printJobs": [ { "type": "receipt" } ]
}
```

Errors: `409 SESSION_NOT_OPEN`, `422 SESSION_REQUIRED`, `422 ACCOUNT_NOT_IN_POS`, `422 PAYMENT_EXCEEDS_BALANCE`, `422 REFERENCE_REQUIRED`.

#### POST `/orders/:id/split`

**Split the bill.** Equal parts, or by items. Calling again replaces unpaid checks.

Request:

```json
{
  "mode": "items",
  "checks": [
    { "items": [ { "orderItemId": "oi1…", "quantity": 1 } ] },
    {
      "items": [ { "orderItemId": "oi1…", "quantity": 1 }, { "orderItemId": "oi9…", "quantity": 1 } ]
    }
  ]
}
```

Response `data`:

```json
{
  "checks": [
    { "id": "ck1…", "label": "Check 1", "total": "128.80", "balance": "128.80" },
    { "id": "ck2…", "label": "Check 2", "total": "312.40", "balance": "312.40" }
  ]
}
```

Errors: `422 SPLIT_QUANTITY_MISMATCH`, `409 ALREADY_PAID`.

### 3.9 Tables

Uses existing halls and hall_tables. Opening a table is POST /orders with orderType dine_in.

#### GET `/tables`

**Table map.** Captains see only their halls.

| **Query** | **Type** | **Notes** |
|---|---|---|
| `hallId` | uuid | Optional |

Response `data`:

```json
{
  "halls": [
    {
      "id": "h1…",
      "name": "Main hall",
      "tables": [
        {
          "id": "t5…",
          "number": "T5",
          "capacity": 4,
          "state": "occupied",
          "order": {
            "id": "9d2…",
            "orderNumber": "T-019",
            "guests": 3,
            "openedAt": "2026-12-14T13:10:00Z",
            "totalAmount": "640.00",
            "captainName": "Karim"
          }
        },
        { "id": "t6…", "number": "T6", "capacity": 2, "state": "free", "order": null }
      ]
    }
  ]
}
```

#### POST `/orders/:id/move-table`

**Move to another table.**

Request:

```json
{ "toTableId": "t6…" }
```

Response `data`:

```json
{ "tableId": "t6…" }
```

Errors: `409 TABLE_OCCUPIED`.

#### POST `/orders/:id/merge`

**Merge tables.** Items of the source orders move into this one. Sources close as merged and their tables free.

Request:

```json
{ "sourceOrderIds": [ "9d3…" ] }
```

Response `data`:

```json
{
  "id": "9d2…",
  "mergedOrderIds": [ "9d3…" ],
  "subtotal": "230.00",
  "discountAmount": "23.00",
  "serviceCharge": "0.00",
  "deliveryFee": "0.00",
  "taxAmount": "28.98",
  "includedTaxAmount": "0.00",
  "totalAmount": "235.98"
}
```

Errors: `409 ALREADY_PAID`.

#### POST `/orders/:id/print-check`

**Print the check.** Works for dine-in, takeaway and delivery. A dine-in order moves to billing; other types keep their status.

Response `data`:

```json
{ "status": "billing", "printJobs": [ { "type": "check", "printerId": "pr2…" } ] }
```

### 3.10 Delivery

Reuses delivery_man and shipping company dispatch.

#### GET `/delivery-men`

**Available drivers.**

| **Query** | **Type** | **Notes** |
|---|---|---|
| `available` | bool | Only drivers free now |

Response `data`:

```json
[
  {
    "id": "dm3…",
    "name": "Hassan",
    "phone": "0111 555 0199",
    "activeOrders": 1,
    "cashOnHand": "340.00"
  }
]
```

#### POST `/orders/:id/assign`

**Assign driver or company.** One of deliveryManId, shippingCompanyId or auto.

Request:

```json
{ "deliveryManId": "dm3…" }
```

Response `data`:

```json
{ "shippingStatus": "assigned", "deliveryManId": "dm3…" }
```

Errors: `409 INVALID_TRANSITION`.

#### POST `/orders/:id/collect-cash`

**Collect cash from the driver.** Header Idempotency-Key required. Sets isCashCollected, adds cash to the chosen session and completes the order.

Request:

```json
{ "amount": "260.00", "note": "" }
```

Response `data`:

```json
{
  "isCashCollected": true,
  "cashCollectedAt": "2026-12-14T15:20:00Z",
  "status": "completed"
}
```

Errors: `422 SESSION_REQUIRED`, `409 CASH_ALREADY_COLLECTED`, `422 AMOUNT_MISMATCH` (note required).

### 3.11 Printing

The server builds print content; the app sends it to the printer. Reprints use the same call.

#### GET `/orders/:id/print`

**Get print jobs.**

| **Query** | **Type** | **Notes** |
|---|---|---|
| `type` | enum | receipt\|kitchen\|check\|void |
| `round` | int | For kitchen reprint |

Response `data`:

```json
{
  "printJobs": [
    {
      "printerId": "pr1…",
      "type": "kitchen",
      "copies": 1,
      "lines": [
        { "text": "T-019 · Round 2 · T5", "bold": true, "size": 2 },
        { "text": "1 x Mixed grill" },
        { "text": "  – Well done" }
      ]
    }
  ]
}
```

### 3.12 Reports

X report lives under sessions. The day report sums all sessions of the branch and shows each cashier with their own cash.

#### GET `/reports/day`

**Z report for a day.**

Permission: `pos.reports.view`

| **Query** | **Type** | **Notes** |
|---|---|---|
| `date` | YYYY-MM-DD | Branch local date |
| `shiftId` | uuid | Optional. Only this shift |

Response `data`:

```json
{
  "date": "2026-12-14",
  "sessions": 3,
  "byCashier": [
    {
      "cashierManId": "cm2…",
      "name": "Ahmed",
      "shiftName": "Morning",
      "sessions": 2,
      "sales": "16190.00",
      "expectedCash": "9750.00",
      "countedCash": "9735.00",
      "cashDifference": "-15.00"
    },
    {
      "cashierManId": "cm5…",
      "name": "Sara",
      "shiftName": "Morning",
      "sessions": 1,
      "sales": "8400.00",
      "expectedCash": "4200.00",
      "countedCash": "4200.00",
      "cashDifference": "0.00"
    }
  ],
  "sales": { "count": 212, "net": "41230.00" },
  "byOrderType": [],
  "byFinancialAccount": [],
  "cashDifference": "-15.00",
  "voids": { "count": 4, "amount": "310.00" },
  "refunds": { "count": 1, "amount": "115.00" }
}
```

## PART 4: ERRORS AND REALTIME

#### 4.1 Error reasons

| **HTTP** | **Reason** | **When** | **App should** |
|---|---|---|---|
| 409 | `SESSION_NOT_OPEN` | Order, payment or cash call without an open session | Open the session screen |
| 422 | `SESSION_REQUIRED` | Several sessions are open and X-Session-Id is missing | Ask the cashier which drawer to use |
| 409 | `SHIFT_TIME_NOT_ENDED` | Continue called before the shift time ended | Ignore |
| 409 | `CASH_POINT_IN_USE` | The cash point already has an open session | Pick another cash point |
| 400 | `CASH_POINT_REQUIRED` | Starting a shift without cashPointId when the branch has several POS, or none | Show the returned list |
| 409 | `CASH_POINT_INACTIVE` | The cash point was switched off by the admin | Pick another cash point |
| 409 | `ACCOUNT_SHARED` | This POS shares its cash account with another POS | Ask the admin to give it its own cash account |
| 409 | `INSUFFICIENT_BALANCE` | Cash out is more than the drawer holds | Lower the amount |
| 403 | `CASHIER_NOT_LINKED` | An old cashier account that is not in /cashier-men | Ask the admin to create the cashier again |
| 409 | `OPEN_ORDERS_EXIST` | Closing with open orders | List them, or transfer to a session |
| 409 | `UNCOLLECTED_DELIVERY_CASH` | Closing while drivers hold cash | Collect, or close with a manager |
| 403 | `SHIFT_NOT_AVAILABLE` | Shift is inactive, of another branch, or outside its time (more than maxStartTime minutes before startTime, or after endTime) | Choose another shift |
| 409 | `SHIFT_ALREADY_STARTED` | The cashier already has an open shift | Continue the returned shift |
| 409 | `SHIFT_NOT_STARTED` | Opening a session before starting a shift | Show the start shift screen |
| 409 | `SESSION_STILL_OPEN` | Logout while a session is open | Close the session first |
| 409 | `MODULE_INACTIVE` | The order type or platform is switched off | Refresh bootstrap |
| 409 | `CART_CHANGED` | Another terminal changed the cart first | Show the returned cart and try again |
| 409 | `CART_NOT_ACTIVE` | Cart is abandoned or expired | Start a new cart |
| 409 | `PHONE_EXISTS` | Another customer already has this phone | Select the returned customer |
| 409 | `CASH_ALREADY_COLLECTED` | Collecting the same delivery cash twice | Refresh the order |
| 422 | `REFERENCE_REQUIRED` | Card, wallet or bank payment without a reference | Ask for the transaction number |
| 422 | `SPLIT_QUANTITY_MISMATCH` | Split items do not add up to the order | Fix the split |
| 409 | `CART_EMPTY` | Hold, print or checkout with no items | Add items or abandon |
| 409 | `CART_CONVERTED` | Cart already became an order | Open the returned orderId |
| 409 | `TABLE_OCCUPIED` | Opening or moving to a busy table | Refresh the table map |
| 409 | `ITEM_ALREADY_SENT` | Editing a sent item | Offer void instead |
| 409 | `NOTHING_TO_SEND` | Send with no new items | Ignore |
| 409 | `INVALID_TRANSITION` | Status change not allowed | Refresh the order |
| 409 | `NOT_PAID` | Completing an unpaid order | Open payment |
| 409 | `ALREADY_PAID` | Discount, merge or split after payment | Refund flow instead |
| 409 | `PRICE_CHANGED` | expectedTotal differs from the server total at checkout | Show the new total and confirm |
| 409 | `IDEMPOTENCY_CONFLICT` | Same key, different body | Generate a new key |
| 422 | `FOOD_UNAVAILABLE` | Item off or out of stock | Remove the item |
| 422 | `OUT_OF_ZONE` | Address outside delivery zones | Switch to takeaway or another address |
| 422 | `PAYMENT_REQUIRED` | Takeaway checkout without full payment | Open payment |
| 422 | `COUPON_INVALID` | Coupon expired, unknown or not allowed | Remove the coupon |
| 422 | `ACCOUNT_NOT_IN_POS` | Financial account is inactive or not linked to this POS | Refresh bootstrap |
| 422 | `PAYMENT_EXCEEDS_BALANCE` | Non-cash amount over the balance | Lower the amount |
| 422 | `DISCOUNT_LIMIT` | Manual discount above the setting | Ask a manager |
| 422 | `AMOUNT_MISMATCH` | Collected cash differs from due | Add a note |
| 403 | `PERMISSION_DENIED` | Missing POS permission | Ask for a manager login |

#### 4.2 Realtime events

Each terminal joins the room of its branch after login.

| **Event** | **Payload** | **When** |
|---|---|---|
| `shift.ended` | `{ cashierShiftId, name, expectedEndAt, timeEnded, overtimeMinutes, openSessions }` | Built. Shift time ended and the cashier is still open. Sent once, over the socket, to that cashier only. The app shows the dialog: Continue or Close shift |
| `cart.updated` | `{ id, label, status, version }` | Cart held, changed, converted, abandoned or expired; refreshes the held list on every terminal |
| `order.created` | `{ id, orderNumber, orderType, source }` | A new order, including online orders waiting to be accepted |
| `order.updated` | `{ id, status, paymentStatus }` | Any status or payment change |
| `order.assigned` | `{ id, deliveryManId }` | Driver assigned (also FCM to the driver) |
| `table.updated` | `{ tableId, state, orderId }` | Table opened, moved, merged, billed or freed |
| `kitchen.round` | `{ orderId, round, printerIds }` | Items sent, so a kitchen display can show them |
| `menu.updated` | `{ version }` | Price, availability, module or platform changed; the backend cache is already cleared, so call /menu or /bootstrap again |
| `session.closed` | `{ sessionId }` | Refresh the open sessions on that cashier's terminals |

## PART 5: DECISIONS AND PENDING ITEMS

### Decided (from the POS edits file and your answers)

1. Login takes one `identifier`: phone, `userName` or email. Each is unique across all restaurants.
2. `restaurantId` is inside `restaurant`, and `branchId` is inside `branch`.
3. `/auth/me` is now `/auth/profile`.
4. The backend caches the data, not the app.
5. Login does not start the shift. `POST /shifts/start` starts it and opens the first session in the same call. `POST /shifts/close` or logout closes it. Closing a session does not.
6. Customers can be updated with `PUT`, and created with `addresses`.
7. Held carts have their own endpoint, `GET /carts/held`.
8. The cart part went from 11 endpoints to 8. A normal order needs 2 calls.
9. The check can be printed for takeaway too.
10. A cashier can have several sessions open at once, each on a different POS.
11. Many cashiers can work the same shift, each with their own cash.
12. When the shift time ends, the cashier gets one socket notice and a dialog: continue the same shift (overtime), or close it and start another. There is no reminder, and nothing closes by itself.
13. A POS has one open session at a time, so two cashiers never share a drawer. A second one gets `CASH_POINT_IN_USE`.
14. `percentageType` is `increase` or `decrease`, and `due` is an on/off switch on each platform.
15. Modules are switched in one branch, or in all branches at once.
16. POS orders have their own daily number (1, 2, 3…), separate from online orders.

### Backend must fix before POS orders

1. **`orders.user_id` is required.** Takeaway customers without a phone have no user, so it must allow empty.
