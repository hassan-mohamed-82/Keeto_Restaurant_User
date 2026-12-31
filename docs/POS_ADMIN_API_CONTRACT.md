# KEETO POS ADMIN API CONTRACT (v1.1)

Everything the **restaurant admin panel** does for the POS: setup, POS orders and reports. What the cashier's app calls is in **[POS_API_CONTRACT.md](POS_API_CONTRACT.md)**. The same contract as a page is in `pos-admin-api-contract.html`.

**How to read it**

| **Part** | **What it is for** |
|---|---|
| Part 0 | Rules that apply to every call |
| Part 1 | Setup: what to prepare before the POS opens |
| Part 2 | POS orders, reports and money |
| Part 3 | Every endpoint with its request and response |
| Part 4 | Errors |
| Part 5 | Decisions |

**First setup, in order:** login, choose the branch, create the card or wallet accounts, create the POS, create the cashiers, then create the shifts. Halls, tables and captains are only for dine-in.

## PART 0: GLOBAL RULES

- **Base path:** `/api/restaurant`. In Part 3 the paths are relative to `/api`, because notes and food offers are under `/api/pos` but still use the admin token.
- **Token:** `Authorization: Bearer <token>` from `POST /api/restaurant/auth/login`. A cashier token is refused.
- **Branch users:** a user limited to one branch sees and changes only that branch. The owner sees every branch and can filter with `branchId`.
- **Permissions:** POS orders use the `order` permission, reports use `report`, and platforms use `groupModules`.
- **Money** is text with 2 decimals, such as `"125.50"`. The exception is `cash` on the POS, which is a number.

```json
{ "success": true, "data": { "message": "Orders fetched successfully", "data": {} } }
```

**Examples show what is inside `data.data`.** Endpoints marked "directly in data" don't have the inner `data`. A list has `pagination` next to it, inside `data`. A new record returns 201, everything else 200.

```json
{
  "success": false,
  "error": { "code": 409, "message": "…", "details": { "reason": "POS_HAS_MOVEMENTS" } }
}
```

Show `message` to the user and use `details.reason` in the code. A failed validation returns 400 with `details` as a list: `[{ "field": "email", "message": "Invalid email" }]`.

## PART 1: SETUP

**Everything here is built.** Run `add_pos_cash_accounts.sql`, then `add_pos_admin_setup.sql`, then `add_cashier_login.sql`, then `add_pos_shifts_sessions.sql`, then `add_pos_carts_orders.sql`, then `add_pos_delivery.sql`, then `add_pos_dine_in.sql`, then `add_pos_order_details.sql`, then `add_shift_closings.sql`, then `add_pos_cart_kitchen.sql`, then `add_printer_role.sql`, then `add_hall_layout.sql`, then `add_pos_service_charge.sql`, before starting the new code.

### 1.1 Cashiers who log in: `/cashier-men`

Full CRUD: `GET`, `POST`, `GET /:id`, `PUT /:id`, `DELETE /:id`. Also `PATCH /:id/toggle-status`.

```json
{ "name": "Ahmed Ali", "email": "ahmed@example.com", "password": "••••••", "phone": "0100 555 0147", "branchId": "b1…", "status": true }
```

If you don't send a `userName`, the server generates one (example `ahmed4821`).

The cashier logs in with the phone, `userName` or email, so each is **unique across all restaurants**. A repeated value returns 400 with `details.reason`: `PHONE_EXISTS`, `USER_NAME_EXISTS` or `EMAIL_EXISTS`. A `userName` must contain a letter and can't contain `@`. A phone is digits only; spaces and dashes are removed.

**Permissions:** `roles` is a list of POS permissions. `GET /cashier-men/permissions` returns the allowed ones with Arabic and English names; any other name is refused with 400. `PUT` replaces the whole list and works at once.

### 1.2 Shifts: `/shifts`

Full CRUD plus `PATCH /:id/toggle-status`, and `POST /:id/close` to close the whole shift for the day once every cashier has closed theirs. The older names `from` and `to` still work.

```json
{ "name": "Morning", "branchId": "b1…", "startTime": "08:00", "endTime": "16:00", "maxStartTime": 30, "status": "active" }
```

`maxStartTime` is how many **minutes before** `startTime` a cashier can start the shift: 30, 60 and so on, up to 720. In this example it can be started from 07:30 until the shift ends. Without it, or with 0, it can be started from 08:00.

### 1.3 POS and its accounts: `/cashiers`

Two keys are new:

| **Key** | **Type** | **Meaning** |
|---|---|---|
| `cash` | number | On create: opening cash. In responses: the cash in this POS now |
| `financialAccountIds` | string[] | The accounts this POS can take payment on. Many are allowed. Same branch only, and each needs a type (card, wallet or bank) |

```json
{ "name": "Front counter", "branchid": "b1…", "cash": 500, "financialAccountIds": ["fa2…", "fa3…"] }
```

The POS's own cash account is created automatically and added to the list. `PUT /cashiers/:id/cash-status` with `{ "enabled": false }` turns cash off. `cash` can't be edited with `PUT`; use the adjust endpoint.

### 1.4 Modules: Dine In, Takeaway, Delivery

| **Endpoint** | **What it does** |
|---|---|
| GET `/modules?branchId=` | Lists the three modules with their status. Without `branchId`: all branches, and the status can also be `mixed` |
| PUT `/modules/:type` | Opens or closes one: `{ "branchId": "b1…", "status": "inactive" }`. For every branch: `{ "allBranches": true, "status": "inactive" }` |

`:type` is `dine_in`, `takeaway` or `delivery`. A closed module disappears from the POS. At least one must stay active.

### 1.5 Platforms: `/group-modules`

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

### 1.6 Product: POS, online or both

In the product API: `channel` is `"pos"`, `"online"` or `"all"`. The admin panel only needs to show the option.

### 1.7 Printers: `/printers`

A branch with one printer needs nothing: leave `role` as `all`. With more, set `role` on each one:

| **role** | **What it prints** |
|---|---|
| `kitchen` | Kitchen papers, and the void paper when an item is cancelled |
| `receipt` | Receipts, checks before payment, and session, shift and day reports |
| `all` | Everything that has no printer of its own |

Use **one** `receipt` and **one** `kitchen` printer per branch. With two of the same role the server can't choose, and the cashier's app has to. Save the printer with its `branchId`, or it is never chosen automatically.

### 1.8 Service fees: `/service-fees`

An extra amount the restaurant adds to the bill, such as 12% service on tables. The admin sets how much, on which order types, and in which branches.

> The POS adds these fees to its orders by itself. Run `add_pos_service_charge.sql` first.

```json
{ "name": "Service", "nameAr": "خدمة", "amount": 12, "amountType": "percentage", "modules": ["dine_in"], "branchIds": ["b1…"], "status": "active" }
```

| **Key** | **Meaning** |
|---|---|
| `amountType` | `percentage`: a percentage of the bill. `value`: a fixed amount in pounds |
| `amount` | 12 means 12% or 12 pounds, by `amountType`. The server accepts a percentage over 100, so check it in the form |
| `modules` | `dine_in`, `take_away`, `delivery`, `car` or `all`. Note `take_away`: POS orders write it `takeaway` |
| `branchIds` | At least one branch. A new branch is not added by itself |
| `status` | `active` or `inactive` |

**In the admin panel (built)**

1. Open the form with GET `/service-fees/options`: branches, modules and amount types.
2. Save with POST `/service-fees`.
3. Show the list with GET `/service-fees`. Open one with GET `/service-fees/:id` to see its branches.
4. Stop it for a while with PATCH `/service-fees/:id/toggle-status`. Delete it only when it was a mistake.

**On the POS**

1. The cashier opens a table or a cart. The server finds the active fees of that branch and order type and adds them together.
2. A percentage is calculated on the items after the coupon, without tax and delivery fee. 12% of 200.00 is 24.00. A fixed amount is added once per order. An order without items has no fee.
3. The amount shows in `serviceCharge` and is part of `totalAmount`. It changes with the items. The cashier types nothing.
4. If the admin changes a fee while a cart is waiting, checkout answers `PRICE_CHANGED` with the new total, so the cashier tells the customer first. An open table takes the new fee the next time its items change.
5. It prints on its own line on the check and the receipt, never on kitchen papers. A split bill shares it between the checks.
6. After payment the order keeps its amount, even if the admin changes the fee later. A refund of one item gives back its share of the fee too.
7. The reports show the total in `serviceCharges`.

**Rules**

- **No tax on the service fee.** Tax is calculated on the items only.
- **Platform orders (such as Talabat) have no service fee**, because the customer pays the platform's price.
- **Online orders are not charged** this fee.
- `car` has no POS order type, so it does nothing on the POS.

Two different things have this name. `serviceFee` in online orders and the restaurant wallet is what the **Keeto platform** takes for each order, from the business plan. This part is about what the **restaurant** charges its customers.

### 1.9 Drawing the hall: `/halls/:id/layout`

The admin draws each hall once, and the cashier sees the same drawing on the POS. The drawing is a few numbers for each table, not a picture.

1. Create the hall and its tables as usual: number and capacity. New tables have no place yet.
2. Open "Draw the hall": `GET /halls/:id/layout`. Before the first save `isDrawn` is false and the floor is an empty 1000 x 600.
3. Show the tables with `layout: null` in a "Not placed yet" list beside the floor. The admin drags each one to its place, picks its shape, resizes and rotates it.
4. The admin adds the fixed things: `wall`, `door`, `window`, `cashier`, `kitchen`, `bar`, `stairs`, `toilet`, `plant` or `other`, with an optional `label`.
5. **Save** sends everything once: `PUT /halls/:id/layout`. All of it is saved, or nothing.
6. Open POS screens get the socket event `layout.updated` about 2 seconds later and draw the hall again.

```json
{
  "layout": {
    "width": 1000,
    "height": 600,
    "elements": [
      { "type": "door", "label": "Main door", "x": 440, "y": 590, "width": 120, "height": 10, "rotation": 0 },
      { "type": "cashier", "label": null, "x": 20, "y": 20, "width": 160, "height": 50, "rotation": 0 }
    ]
  },
  "tables": [
    { "id": "t5…", "layout": { "shape": "round", "x": 120, "y": 160, "width": 80, "height": 80, "rotation": 0 } },
    { "id": "t6…", "layout": { "shape": "rectangle", "x": 300, "y": 160, "width": 160, "height": 80, "rotation": 90 } },
    { "id": "t7…", "layout": null }
  ]
}
```

- `x` and `y` are the top left corner before the rotation. `rotation` is in degrees, clockwise, around the center. If your drawing library rotates around the corner (Konva does), set its offset to the center.
- Sizes are **floor units, not pixels**, so the drawing fits any screen. Decimals are rounded.
- `elements` replaces the old list, so always send all of them.
- A table that isn't sent keeps its place. `layout: null` takes it off the drawing without deleting it.
- The center of every table and element must be inside the floor, or the save returns 400. Tables may overlap; warn the admin in the editor.
- A table moved to another hall loses its place, because the place belonged to the old drawing.
- Drawing never changes an open order: a busy table can be moved on the drawing.

## PART 2: POS ORDERS, REPORTS AND MONEY

### 2.1 Orders and reports

| **Endpoint** | **What it does** |
|---|---|
| GET `/pos/orders` | POS orders only, read only. Also `/pos/orders/numbers`, `/pos/orders/:id` and `/pos/orders/:id/invoice` (PDF). `/order` now lists online orders only |
| GET `/pos/reports/daily` | Sales, money by financial account and order types, for the period and for each day |
| GET `/pos/reports/shifts` | Every shift with its sales, financial accounts, cashiers, drawers and cash difference |
| GET `/pos/reports/products` | Quantity and sales of each product |
| GET `/pos/reports/daily/receipt`, `/shifts/receipt`, `/products/receipt` | The same reports as a PDF for the 80 mm receipt printer. Same filters, and `lang` |
| GET `/report/pos` | POS sales and cash differences by branch, POS, cashier, day, order type, platform and account. Filters: `startDate`, `endDate`, `branchId`, `cashierId` (POS), `cashierManId`, `shiftId`. Default: today |

Orders are read only here: the cashier changes them on the POS. The keys and filters of each one are in Part 3.

### 2.2 Money

| **Endpoint** | **What it does** |
|---|---|
| POST `/FinancialAccount/transfer` | Moves money between accounts, such as POS to branch safe |
| POST `/FinancialAccount/:id/adjust` | Corrects a balance after counting |
| GET `/FinancialAccount/transactions` | Lists every money movement |
| GET `/report/cash` | Cash by restaurant, branch, POS and account |

## PART 3: EVERY ENDPOINT WITH ALL ITS KEYS

Paths are relative to `/api`. Requests and answers come from test runs; a few come from the code.

### 3.1 Start

The token, and the branch to work on.

#### Auth

**POST `/restaurant/auth/login`**: Login. This answer is directly in data.

Request:

```json
{ "email": "owner@example.com", "password": "••••••", "deviceType": "web" }
```

Response:

```json
{
  "message": "Owner logged in successfully",
  "token": "eyJhbGci…",
  "refreshToken": "eyJhbGci…",
  "admin": {
    "id": "id…",
    "name": "O",
    "email": "owner@example.com",
    "phoneNumber": "…",
    "roleId": null,
    "permissions": [],
    "status": "active",
    "type": "owner",
    "restaurantId": "r1…",
    "restaurantName": "PM",
    "restaurantNameAr": null,
    "restaurantNameFr": null,
    "restaurantLogo": "…",
    "branchId": null,
    "branchName": null,
    "branchNameAr": null,
    "branchNameFr": null,
    "fcmToken": null
  },
  "schedules": []
}
```

**POST `/restaurant/auth/refresh`**: Refresh token. This answer is directly in data.

Request:

```json
{ "refreshToken": "adminRefreshToken…" }
```

Response:

```json
{
  "message": "Token refreshed successfully",
  "token": "eyJhbGci…",
  "refreshToken": "eyJhbGci…"
}
```

**POST `/restaurant/auth/logout`**: Logout. This answer is directly in data.

Request:

```json
{ "refreshToken": "adminRefreshToken…", "deviceType": "web" }
```

Response:

```json
{ "message": "Logged out successfully and FCM token dissociated" }
```

#### Branches (pick one)

**GET `/restaurant/branches`**: Get my branches.

Response:

```json
[
  {
    "id": "id…",
    "name": "PM branch",
    "nameAr": null,
    "nameFr": null,
    "address": "…",
    "addressAr": null,
    "addressFr": null,
    "deliveryRadiusKm": "0.00",
    "lat": null,
    "lng": null,
    "phoneNumber": null,
    "status": "active",
    "inactiveReason": null,
    "visa_status": true,
    "cash_status": true,
    "modules": [ "delivery" ],
    "zone": null
  }
]
```

### 3.2 POS orders and reports

What was sold, by whom, and where the money went.

#### POS Orders

**GET `/restaurant/pos/orders`**: POS orders. Orders made on the POS only, newest first. Read only: the cashier changes them on the POS. GET /restaurant/order, its status lists, numbers and report-pdf now have online orders only; source=pos still shows POS orders there. Uses the order read permission. Filters: status (POS statuses, with commas), orderType, paymentStatus, branchId, cashPointId, cashierManId, sessionId, tableId, groupModuleId, deliveryManId, search, from, to, page, limit. The answer also has pagination.

Response:

```json
[
  {
    "id": "9d2…",
    "orderNumber": "ORD-…",
    "dailyOrderNumber": 19,
    "orderType": "dine_in",
    "orderSource": "pos",
    "status": "billing",
    "paymentStatus": "unpaid",
    "groupModuleId": null,
    "deliveryManId": null,
    "tableId": "t5…",
    "tableNumber": "T5",
    "guests": 4,
    "totalAmount": "376.20",
    "customerName": null,
    "createdAt": "2026-12-14T13:00:00.000Z",
    "customerPhone": null,
    "branchId": "b1…",
    "branchName": "Nasr City",
    "cashierManId": "cm1…",
    "cashierName": "Ahmed",
    "cashPointId": "c1…",
    "cashPointName": "POS 1",
    "sessionId": "s1…",
    "paymentName": "Not paid yet",
    "paymentNameAr": "لم يُدفع بعد"
  }
]
```

**GET `/restaurant/pos/orders/numbers`**: POS order numbers. Takes the same filters.

Response:

```json
{
  "totalOrders": 61,
  "statusCounts": { "completed": 55, "open": 4, "billing": 2 },
  "typeCounts": { "takeaway": 42, "delivery": 9, "dine_in": 10 }
}
```

**GET `/restaurant/pos/orders/:id`**: POS order details. The Order object of the POS, plus these names.

Response:

```json
{
  "branch": { "id": "b1…", "name": "Nasr City", "nameAr": "مدينة نصر" },
  "cashier": { "id": "cm1…", "name": "Ahmed" },
  "cashPoint": { "id": "c1…", "name": "POS 1" },
  "platform": null
}
```

**GET `/restaurant/pos/orders/:id/invoice`**: POS order receipt (PDF). The same receipt that the cashier prints. Query: lang (ar by default, or en) and checkId. The answer is the PDF file.

#### POS Reports

**GET `/restaurant/pos/reports/daily`**: Daily report. The total of the period, and the same keys for each day that had activity. An order counts when it was made, money when it was received or returned. netSales = totalSales - refunds. openOrders and cancelledOrders are not in the sales. Filters, all optional and combined: from, to, branchId, cashPointId, cashierManId, shiftId, orderType (takeaway, delivery, dine_in), groupModuleId (platform), financialAccountId. from and to take a day (2026-12-30) or a day with time (2026-12-30T14:00), Cairo time. A day starts when the daily order number restarts. Default: today. At most 366 days. With financialAccountId, orders are the ones paid with that account, fully or partly, at their full total, and financialAccounts shows only that account.

Response:

```json
{
  "from": "2026-12-29T22:00:00.000Z",
  "to": "2026-12-30T21:59:59.999Z",
  "total": {
    "ordersCount": 20,
    "totalSales": "4200.00",
    "refunds": "95.00",
    "netSales": "4105.00",
    "discounts": "50.00",
    "tax": "515.80",
    "includedTax": "0.00",
    "serviceCharges": "0.00",
    "deliveryFees": "60.00",
    "orderTypes": [
      {
        "orderType": "takeaway",
        "ordersCount": 14,
        "totalSales": "2600.00",
        "refunds": "95.00",
        "netSales": "2505.00"
      },
      {
        "orderType": "dine_in",
        "ordersCount": 6,
        "totalSales": "1600.00",
        "refunds": "0.00",
        "netSales": "1600.00"
      }
    ],
    "platforms": [
      {
        "id": "gm1…",
        "name": "Talabat",
        "ordersCount": 2,
        "totalSales": "400.00",
        "refunds": "0.00",
        "netSales": "400.00"
      }
    ],
    "moneyReceived": "3705.00",
    "financialAccounts": [
      {
        "id": "fa1…",
        "name": "Cash - POS 1",
        "type": "cash",
        "received": "2300.00",
        "refunded": "95.00",
        "net": "2205.00"
      },
      {
        "id": "fa2…",
        "name": "Visa",
        "type": "card",
        "received": "1500.00",
        "refunded": "0.00",
        "net": "1500.00"
      }
    ],
    "owedByPlatforms": { "ordersCount": 2, "amount": "400.00" },
    "cashWithDrivers": { "ordersCount": 0, "amount": "0.00" },
    "openOrders": { "ordersCount": 1, "amount": "114.00" },
    "cancelledOrders": { "ordersCount": 1, "amount": "80.00" }
  },
  "days": [
    {
      "date": "2026-12-30",
      "ordersCount": 20,
      "totalSales": "4200.00",
      "refunds": "95.00",
      "netSales": "4105.00",
      "discounts": "50.00",
      "tax": "515.80",
      "includedTax": "0.00",
      "serviceCharges": "0.00",
      "deliveryFees": "60.00",
      "orderTypes": [
        {
          "orderType": "takeaway",
          "ordersCount": 14,
          "totalSales": "2600.00",
          "refunds": "95.00",
          "netSales": "2505.00"
        },
        {
          "orderType": "dine_in",
          "ordersCount": 6,
          "totalSales": "1600.00",
          "refunds": "0.00",
          "netSales": "1600.00"
        }
      ],
      "platforms": [
        {
          "id": "gm1…",
          "name": "Talabat",
          "ordersCount": 2,
          "totalSales": "400.00",
          "refunds": "0.00",
          "netSales": "400.00"
        }
      ],
      "moneyReceived": "3705.00",
      "financialAccounts": [
        {
          "id": "fa1…",
          "name": "Cash - POS 1",
          "type": "cash",
          "received": "2300.00",
          "refunded": "95.00",
          "net": "2205.00"
        },
        {
          "id": "fa2…",
          "name": "Visa",
          "type": "card",
          "received": "1500.00",
          "refunded": "0.00",
          "net": "1500.00"
        }
      ],
      "owedByPlatforms": { "ordersCount": 2, "amount": "400.00" },
      "cashWithDrivers": { "ordersCount": 0, "amount": "0.00" },
      "openOrders": { "ordersCount": 1, "amount": "114.00" },
      "cancelledOrders": { "ordersCount": 1, "amount": "80.00" }
    }
  ]
}
```

**GET `/restaurant/pos/reports/shifts`**: Shifts report. Newest first, one entry for each shift of each day, with all its cashiers and drawers. A shift counts whole, in the day it started. It has the sales and money keys of the daily report too. In each drawer: openingCash + cashSales + deliveryCashCollected + cashIn - cashOut - refunds + other = expectedCash. cash and drawers are always the whole drawer: orderType, groupModuleId and financialAccountId don't change them. counted and difference are null until every drawer is closed. page and limit (20, at most 100). The answer also has pagination. Filters, all optional and combined: from, to, branchId, cashPointId, cashierManId, shiftId, orderType (takeaway, delivery, dine_in), groupModuleId (platform), financialAccountId. from and to take a day (2026-12-30) or a day with time (2026-12-30T14:00), Cairo time. A day starts when the daily order number restarts. Default: today. At most 366 days. With financialAccountId, orders are the ones paid with that account, fully or partly, at their full total, and financialAccounts shows only that account.

Response:

```json
{
  "from": "2026-12-29T22:00:00.000Z",
  "to": "2026-12-30T21:59:59.999Z",
  "shifts": [
    {
      "shiftId": "sh1…",
      "shiftName": "Morning",
      "date": "2026-12-30",
      "branchId": "b1…",
      "branchName": "Nasr City",
      "status": "closed",
      "startedAt": "2026-12-30T06:00:00.000Z",
      "endedAt": "2026-12-30T14:05:00.000Z",
      "ordersCount": 20,
      "totalSales": "4200.00",
      "refunds": "95.00",
      "netSales": "4105.00",
      "discounts": "50.00",
      "tax": "515.80",
      "includedTax": "0.00",
      "serviceCharges": "0.00",
      "deliveryFees": "60.00",
      "orderTypes": [
        {
          "orderType": "takeaway",
          "ordersCount": 14,
          "totalSales": "2600.00",
          "refunds": "95.00",
          "netSales": "2505.00"
        },
        {
          "orderType": "dine_in",
          "ordersCount": 6,
          "totalSales": "1600.00",
          "refunds": "0.00",
          "netSales": "1600.00"
        }
      ],
      "platforms": [
        {
          "id": "gm1…",
          "name": "Talabat",
          "ordersCount": 2,
          "totalSales": "400.00",
          "refunds": "0.00",
          "netSales": "400.00"
        }
      ],
      "moneyReceived": "3705.00",
      "financialAccounts": [
        {
          "id": "fa1…",
          "name": "Cash - POS 1",
          "type": "cash",
          "received": "2300.00",
          "refunded": "95.00",
          "net": "2205.00"
        },
        {
          "id": "fa2…",
          "name": "Visa",
          "type": "card",
          "received": "1500.00",
          "refunded": "0.00",
          "net": "1500.00"
        }
      ],
      "owedByPlatforms": { "ordersCount": 2, "amount": "400.00" },
      "cashWithDrivers": { "ordersCount": 0, "amount": "0.00" },
      "openOrders": { "ordersCount": 1, "amount": "114.00" },
      "cancelledOrders": { "ordersCount": 1, "amount": "80.00" },
      "cash": {
        "expected": "2705.00",
        "counted": "2700.00",
        "difference": "5.00",
        "differenceType": "shortage"
      },
      "cashiers": [
        {
          "cashierManId": "cm1…",
          "name": "Ahmed",
          "status": "closed",
          "startedAt": "2026-12-30T06:00:00.000Z",
          "endedAt": "2026-12-30T14:05:00.000Z",
          "ordersCount": 20,
          "totalSales": "4200.00",
          "refunds": "95.00",
          "netSales": "4105.00"
        }
      ],
      "drawers": [
        {
          "sessionId": "s1…",
          "sessionNumber": "S-0001",
          "cashPointId": "c1…",
          "cashPointName": "POS 1",
          "cashierName": "Ahmed",
          "status": "closed",
          "openedAt": "2026-12-30T06:00:00.000Z",
          "closedAt": "2026-12-30T14:04:00.000Z",
          "openingCash": "500.00",
          "cashSales": "2300.00",
          "deliveryCashCollected": "0.00",
          "cashIn": "0.00",
          "cashOut": "0.00",
          "refunds": "95.00",
          "other": "0.00",
          "expectedCash": "2705.00",
          "countedCash": "2700.00",
          "difference": "5.00",
          "differenceType": "shortage"
        }
      ]
    }
  ]
}
```

**GET `/restaurant/pos/reports/products`**: Products report. What was sold. netQuantity = quantitySold - quantityRefunded. netSales is the price of the lines without what was refunded, before the coupon, the added tax and the delivery fee, so it differs from the sales of the daily report. Also takes categoryId, search (name), sortBy (quantity by default, or sales), page and limit. The answer also has pagination. Filters, all optional and combined: from, to, branchId, cashPointId, cashierManId, shiftId, orderType (takeaway, delivery, dine_in), groupModuleId (platform), financialAccountId. from and to take a day (2026-12-30) or a day with time (2026-12-30T14:00), Cairo time. A day starts when the daily order number restarts. Default: today. At most 366 days. With financialAccountId, orders are the ones paid with that account, fully or partly, at their full total, and financialAccounts shows only that account.

Response:

```json
{
  "from": "2026-12-29T22:00:00.000Z",
  "to": "2026-12-30T21:59:59.999Z",
  "total": {
    "productsCount": 34,
    "quantitySold": 120,
    "quantityRefunded": 2,
    "netQuantity": 118,
    "netSales": "3600.00"
  },
  "products": [
    {
      "foodId": "f2a9…",
      "name": "Chicken shawarma",
      "nameAr": "شاورما فراخ",
      "image": "https://…/shawarma.webp",
      "categoryId": "cat3…",
      "categoryName": "Grill",
      "ordersCount": 18,
      "quantitySold": 25,
      "quantityRefunded": 1,
      "netQuantity": 24,
      "netSales": "2280.00"
    }
  ]
}
```

**GET `/restaurant/pos/reports/daily/receipt`**: Daily report as a receipt (PDF). The answer is a PDF file for an 80 mm printer, in the design of the order receipt. Takes the same filters as the report, and prints their names. lang is ar (default) or en. With more than one day, it ends with one line for each day.

**GET `/restaurant/pos/reports/shifts/receipt`**: Shifts report as a receipt (PDF). The answer is a PDF file for an 80 mm printer, in the design of the order receipt. Takes the same filters as the report, and prints their names. lang is ar (default) or en. Each shift with its accounts, cashiers and drawers. Prints up to 100 shifts unless limit is sent. To print one shift, send shiftId with its day in from and to.

**GET `/restaurant/pos/reports/products/receipt`**: Products report as a receipt (PDF). The answer is a PDF file for an 80 mm printer, in the design of the order receipt. Takes the same filters as the report, and prints their names. lang is ar (default) or en. Also takes categoryId, search and sortBy. Prints up to 500 products unless limit is sent.

#### Cash Report

**GET `/restaurant/report/cash`**: Cash by restaurant, branch, POS and account. Filters: startDate, endDate, branchId, cashierId (POS).

Response:

```json
{
  "restaurant": { "id": "r1…", "name": "PM" },
  "period": { "startDate": null, "endDate": null },
  "balances": { "cash": "475.00", "nonCash": "0.00", "unclassified": "0.00", "total": "475.00" },
  "cashMovements": {
    "opening": "500.00",
    "in": "0.00",
    "out": "25.00",
    "transfersIn": "0.00",
    "transfersOut": "0.00",
    "adjustments": "0.00",
    "net": "475.00"
  },
  "branches": [
    {
      "id": "id…",
      "name": "PM branch",
      "balances": { "cash": "475.00", "nonCash": "0.00", "unclassified": "0.00", "total": "475.00" },
      "cashMovements": {
        "opening": "500.00",
        "in": "0.00",
        "out": "25.00",
        "transfersIn": "0.00",
        "transfersOut": "0.00",
        "adjustments": "0.00",
        "net": "475.00"
      },
      "pos": [
        {
          "id": "id…",
          "name": "Front counter 1",
          "status": "active",
          "cash": {
            "accountId": "accountId…",
            "accountName": "Cash - Front counter",
            "cash_enabled": true,
            "isShared": false,
            "balance": "475.00",
            "movements": {
              "opening": "500.00",
              "in": "0.00",
              "out": "25.00",
              "transfersIn": "0.00",
              "transfersOut": "0.00",
              "adjustments": "0.00",
              "net": "475.00"
            }
          },
          "otherAccounts": []
        }
      ],
      "branchAccounts": [
        {
          "id": "id…",
          "name": "Visa machine 1",
          "type": "card",
          "isActive": true,
          "balance": "0.00",
          "movements": {
            "opening": "0.00",
            "in": "0.00",
            "out": "0.00",
            "transfersIn": "0.00",
            "transfersOut": "0.00",
            "adjustments": "0.00",
            "net": "0.00"
          }
        }
      ]
    }
  ]
}
```

**GET `/restaurant/report/pos`**: POS sales by branch, POS, cashier and day. Filters: startDate, endDate, branchId, cashierId (POS), cashierManId, shiftId. Default: today. At most 366 days.

Response:

```json
{
  "startDate": "2026-12-24",
  "endDate": "2026-12-24",
  "from": "2026-12-14T08:00:00.000Z",
  "to": "2026-12-14T08:00:00.000Z",
  "sessions": 0,
  "openSessions": 0,
  "openingDifference": "0.00",
  "openingDifferenceType": "balanced",
  "expectedCash": "0.00",
  "countedCash": "0.00",
  "cashDifference": "0.00",
  "cashDifferenceType": "balanced",
  "sales": {
    "count": 0,
    "gross": "0.00",
    "refunded": "0.00",
    "net": "0.00",
    "discounts": "0.00",
    "tax": "0.00",
    "includedTax": "0.00",
    "serviceCharges": "0.00",
    "deliveryFees": "0.00",
    "platformDue": "0.00"
  },
  "byOrderType": [
    {
      "orderType": "takeaway",
      "count": 3,
      "gross": "105.34",
      "refunded": "25.08",
      "net": "80.26"
    }
  ],
  "byPlatform": [
    {
      "groupModuleId": "gm1…",
      "name": "Talabat",
      "count": 1,
      "gross": "30.10",
      "refunded": "0.00",
      "net": "30.10",
      "due": "30.10"
    }
  ],
  "byFinancialAccount": [
    {
      "id": "fa1…",
      "name": "Cash - Front counter",
      "type": "cash",
      "payments": 3,
      "received": "100.16",
      "refunded": "25.08",
      "net": "75.08"
    }
  ],
  "refunds": { "count": 0, "amount": "0.00" },
  "voids": { "count": 0, "amount": "0.00" },
  "cancelled": { "count": 0, "amount": "0.00" },
  "openTables": { "count": 0, "amount": "0.00" },
  "uncollectedDelivery": { "orders": 0, "amount": "0.00" },
  "byBranch": [],
  "byCashPoint": [],
  "byCashier": [],
  "byDay": []
}
```

### 3.3 POS setup

What must exist before a cashier can sell.

#### Financial Accounts

**POST `/restaurant/FinancialAccount`**: Create card account. type is cash, card, wallet or bank. in_POS lets a POS use it. This answer is directly in data.

Request:

```json
{
  "name": "Visa machine",
  "branchId": "branchId…",
  "type": "card",
  "balance": "0",
  "in_POS": true,
  "isActive": true,
  "imageUrl": null
}
```

Response:

```json
{ "message": "Financial account created successfully", "id": "id…" }
```

**POST `/restaurant/FinancialAccount`**: Create branch safe. This answer is directly in data. Same answer as "Create card account".

Request:

```json
{
  "name": "Branch safe",
  "branchId": "branchId…",
  "type": "cash",
  "balance": "0",
  "in_POS": false,
  "isActive": true
}
```

**GET `/restaurant/FinancialAccount`**: Get all accounts. This answer is directly in data.

Response:

```json
[
  {
    "account": {
      "id": "id…",
      "name": "Visa machine",
      "restaurantId": "r1…",
      "branchId": "branchId…",
      "isActive": true,
      "imageUrl": null,
      "balance": "0.00",
      "in_POS": true,
      "type": "card",
      "createdAt": "2026-12-14T08:00:00.000Z",
      "updatedAt": "2026-12-14T08:00:00.000Z"
    },
    "branch": "… the branch …",
    "restaurant": "… the restaurant …"
  }
]
```

**GET `/restaurant/FinancialAccount/select`**: Get branches for select. This answer is directly in data.

Response:

```json
[
  {
    "id": "id…",
    "restaurantId": "r1…",
    "name": "PM branch",
    "nameAr": null,
    "nameFr": null,
    "address": "…",
    "addressAr": null,
    "addressFr": null,
    "phoneNumber": null,
    "zoneId": "…",
    "deliveryRadiusKm": "0.00",
    "lat": null,
    "lng": null,
    "status": "active",
    "inactiveReason": null,
    "cash_status": true,
    "visa_status": true,
    "modules": null,
    "createdAt": "2026-12-14T08:00:00.000Z"
  }
]
```

**GET `/restaurant/FinancialAccount/:id`**: Get account by id. This answer is directly in data. Same answer as "Get all accounts".

**PUT `/restaurant/FinancialAccount/:id`**: Update account. This answer is directly in data. Same answer as "Create card account".

Request:

```json
{ "name": "Visa machine 1", "branchId": "branchId…", "type": "card" }
```

**PUT `/restaurant/FinancialAccount/status/:id`**: Change account status.

Request:

```json
{ "isActive": true }
```

Response:

```json
{ "message": "Financial account status updated successfully" }
```

**POST `/restaurant/FinancialAccount/transfer`**: Transfer between accounts.

Request:

```json
{
  "fromAccountId": "cashAccountId…",
  "toAccountId": "safeAccountId…",
  "amount": "100.00",
  "note": "Handover to the safe"
}
```

Response:

```json
{
  "transferId": "transferId…",
  "amount": "100.00",
  "from": { "id": "id…", "balance": "375.00" },
  "to": { "id": "id…", "balance": "100.00" }
}
```

**POST `/restaurant/FinancialAccount/:id/adjust`**: Adjust balance after a count.

Request:

```json
{ "countedBalance": "395.00", "reason": "Counted the drawer" }
```

Response:

```json
{
  "id": "id…",
  "previousBalance": "375.00",
  "balance": "395.00",
  "difference": "20.00",
  "differenceType": "over"
}
```

**GET `/restaurant/FinancialAccount/transactions`**: Get all movements. Filters: startDate, endDate, branchId, cashierId (POS), financialAccountId, type, page, limit. type is opening_balance, sale, refund, delivery_cash, cash_in, cash_out, expense, expense_reversal, transfer_in, transfer_out, adjustment or platform_payment.

Response:

```json
{
  "data": [
    {
      "id": "ft1…",
      "restaurantId": "r1…",
      "branchId": "b1…",
      "cashierId": "c1…",
      "financialAccountId": "fa1…",
      "sessionId": "s19…",
      "type": "sale",
      "direction": "in",
      "amount": "235.98",
      "balanceAfter": "735.98",
      "referenceType": "order",
      "referenceId": "8c1e…",
      "note": null,
      "createdBy": "cm2…",
      "createdAt": "2026-12-14T10:02:10.000Z",
      "accountName": "Cash - Front counter",
      "accountType": "cash",
      "branchName": "Nasr City",
      "cashierName": "Front counter",
      "createdByName": "Ahmed"
    }
  ],
  "pagination": { "page": 1, "limit": 20, "totalItems": 1, "totalPages": 1 }
}
```

**DELETE `/restaurant/FinancialAccount/:id`**: Delete account.

Response:

```json
"… the database result …"
```

#### POS (cash points)

**POST `/restaurant/cashiers`**: Create POS. Only name and branchid are required. Its cash account is made automatically. financialAccountId can be sent instead, to use an existing cash account that no other POS uses; then leave cash out. openingBalance is the old name of cash.

Request:

```json
{
  "name": "Front counter",
  "ar_name": "كاشير المدخل",
  "branchid": "branchId…",
  "status": "active",
  "cashier_active": true,
  "cash": 500,
  "financialAccountIds": [ "cardAccountId…" ]
}
```

Response:

```json
{
  "id": "id…",
  "name": "Front counter",
  "financialAccountId": "financialAccou…",
  "cash": 500,
  "cashAccountId": "cashAccountId…",
  "financialAccountIds": [ "financialAccou…", "financialAccou…" ]
}
```

**GET `/restaurant/cashiers`**: Get all POS.

Response:

```json
[
  {
    "cashiers": {
      "id": "id…",
      "restaurantid": "r1…",
      "name": "Front counter",
      "ar_name": "كاشير المدخل",
      "status": "active",
      "branchid": "branchid…",
      "cashier_active": true,
      "financialAccountId": "financialAccou…",
      "cashierManId": null,
      "createdAt": "2026-12-14T08:00:00.000Z",
      "updatedAt": "2026-12-14T08:00:00.000Z"
    },
    "FinancialAccounts": {
      "id": "id…",
      "name": "Cash - Front counter",
      "restaurantId": "r1…",
      "branchId": "branchId…",
      "isActive": true,
      "imageUrl": null,
      "balance": "500.00",
      "in_POS": true,
      "type": "cash",
      "createdAt": "2026-12-14T08:00:00.000Z",
      "updatedAt": "2026-12-14T08:00:00.000Z"
    },
    "cash_enabled": true,
    "cash": 500,
    "cashAccountId": "cashAccountId…",
    "financialAccountIds": [ "financialAccou…", "financialAccou…" ],
    "cashier_man": null
  }
]
```

**GET `/restaurant/cashiers/active`**: Get active POS.

Response:

```json
{
  "allCashiers": [
    {
      "id": "id…",
      "restaurantid": "r1…",
      "name": "Front counter",
      "ar_name": "كاشير المدخل",
      "status": "active",
      "branchid": "branchid…",
      "cashier_active": true,
      "financialAccountId": "financialAccou…",
      "cashierManId": null,
      "createdAt": "2026-12-14T08:00:00.000Z",
      "updatedAt": "2026-12-14T08:00:00.000Z"
    }
  ],
  "activefinicialaccounts": [
    {
      "id": "id…",
      "name": "Visa machine 1",
      "restaurantId": "r1…",
      "branchId": "branchId…",
      "isActive": true,
      "imageUrl": null,
      "balance": "0.00",
      "in_POS": true,
      "type": "card",
      "createdAt": "2026-12-14T08:00:00.000Z",
      "updatedAt": "2026-12-14T08:00:00.000Z"
    }
  ]
}
```

**GET `/restaurant/cashiers/:id`**: Get POS by id.

Response:

```json
{
  "cashiers": {
    "id": "id…",
    "restaurantid": "r1…",
    "name": "Front counter",
    "ar_name": "كاشير المدخل",
    "status": "active",
    "branchid": "branchid…",
    "cashier_active": true,
    "financialAccountId": "financialAccou…",
    "cashierManId": null,
    "createdAt": "2026-12-14T08:00:00.000Z",
    "updatedAt": "2026-12-14T08:00:00.000Z"
  },
  "FinancialAccounts": {
    "id": "id…",
    "name": "Cash - Front counter",
    "restaurantId": "r1…",
    "branchId": "branchId…",
    "isActive": true,
    "imageUrl": null,
    "balance": "500.00",
    "in_POS": true,
    "type": "cash",
    "createdAt": "2026-12-14T08:00:00.000Z",
    "updatedAt": "2026-12-14T08:00:00.000Z"
  },
  "cash_enabled": true,
  "cash": 500,
  "cashAccountId": "cashAccountId…",
  "financialAccountIds": [ "financialAccou…", "financialAccou…" ]
}
```

**PUT `/restaurant/cashiers/:id`**: Update POS. This answer is directly in data.

Request:

```json
{ "name": "Front counter 1", "financialAccountIds": [ "cardAccountId…" ] }
```

Response:

```json
{ "message": "Cashier updated successfully" }
```

**PUT `/restaurant/cashiers/:id/cash-status`**: Turn cash on or off.

Request:

```json
{ "enabled": true }
```

Response:

```json
{
  "id": "id…",
  "financialAccountId": "financialAccou…",
  "cash_enabled": true,
  "balance": "500.00"
}
```

**POST `/restaurant/cashiers/:id/cash-account`**: Give an old POS its own cash account. Only for a POS that shares a cash account.

Request:

```json
{ "openingBalance": "0" }
```

Response:

```json
{ "id": "c1…", "financialAccountId": "fa1…", "balance": "0.00" }
```

**DELETE `/restaurant/cashiers/:id`**: Delete POS. Refused with POS_HAS_MOVEMENTS once it has cash movements.

Response:

```json
{ "message": "Cashier deleted successfully" }
```

#### Cashier Men

**POST `/restaurant/cashier-men`**: Create cashier. phone, password and branch_id are required. branchId and user_name work too. roles are the POS permissions. report_perimission (spelled this way in the API) is unactive, financial or all_reports. image is base64. roles takes only the keys of GET /cashier-men/permissions; an unknown one returns 400.

Request:

```json
{
  "name": "أحمد إبراهيم",
  "phone": "01005550147",
  "password": "••••••",
  "branch_id": "branchId…",
  "roles": [
    "pos.drawer.cash_movement",
    "pos.order.cancel",
    "pos.order.refund",
    "pos.order.void",
    "pos.reports.view"
  ],
  "report_perimission": [ "financial" ],
  "status": true,
  "email": "ahmed@example.com",
  "userName": "ahmed4821",
  "my_id": null,
  "image": null
}
```

Response:

```json
{
  "id": "id…",
  "restaurantId": "r1…",
  "branchId": "branchId…",
  "my_id": null,
  "name": "أحمد إبراهيم",
  "userName": "ahmed4821",
  "phone": "01005550147",
  "email": null,
  "image": null,
  "roles": [
    "pos.drawer.cash_movement",
    "pos.order.cancel",
    "pos.order.refund",
    "pos.order.void",
    "pos.reports.view"
  ],
  "report_perimission": [ "financial" ],
  "status": true,
  "createdAt": "2026-12-14T08:00:00.000Z",
  "updatedAt": "2026-12-14T08:00:00.000Z"
}
```

**GET `/restaurant/cashier-men`**: Get all cashiers. Filters: search, branchId, my_id, status, page, limit, all=true.

Response:

```json
{
  "data": [
    {
      "id": "id…",
      "my_id": null,
      "name": "أحمد إبراهيم",
      "user_name": "ahmed4821",
      "userName": "ahmed4821",
      "phone": "01005550147",
      "email": null,
      "image": null,
      "roles": [
        "pos.drawer.cash_movement",
        "pos.order.cancel",
        "pos.order.refund",
        "pos.order.void",
        "pos.reports.view"
      ],
      "report_perimission": [ "financial" ],
      "status": true,
      "branch": { "id": "id…", "name": "PM branch" },
      "cashier": null,
      "map": null,
      "createdAt": "2026-12-14T08:00:00.000Z",
      "updatedAt": "2026-12-14T08:00:00.000Z"
    }
  ],
  "pagination": { "page": 1, "limit": 10, "totalItems": 1, "totalPages": 1 }
}
```

**GET `/restaurant/cashier-men/branches`**: Get branches and permissions.

Response:

```json
{
  "branches": [ { "id": "id…", "name": "PM branch" } ],
  "report_perimission": [ "unactive", "financial", "all_reports" ]
}
```

**GET `/restaurant/cashier-men/permissions`**: Get POS permissions. The names allowed in roles. Show them as checkboxes and send the chosen key values in roles. The names are fixed in the server.

Response:

```json
[
  { "key": "pos.order.cancel", "name": "Cancel an order", "nameAr": "إلغاء طلب" },
  {
    "key": "pos.order.void",
    "name": "Remove an item sent to the kitchen",
    "nameAr": "حذف صنف اتبعت للمطبخ"
  },
  { "key": "pos.order.refund", "name": "Refund money", "nameAr": "استرجاع فلوس للعميل" },
  {
    "key": "pos.drawer.cash_movement",
    "name": "Put cash in or take it out of the drawer",
    "nameAr": "إيداع أو سحب كاش من الدرج"
  },
  {
    "key": "pos.reports.view",
    "name": "See the day report of the branch",
    "nameAr": "عرض تقرير اليوم للفرع"
  }
]
```

**GET `/restaurant/cashier-men/:id`**: Get cashier by id.

Response:

```json
{
  "id": "id…",
  "my_id": null,
  "name": "أحمد إبراهيم",
  "user_name": "ahmed4821",
  "userName": "ahmed4821",
  "phone": "01005550147",
  "email": null,
  "image": null,
  "roles": [
    "pos.drawer.cash_movement",
    "pos.order.cancel",
    "pos.order.refund",
    "pos.order.void",
    "pos.reports.view"
  ],
  "report_perimission": [ "financial" ],
  "status": true,
  "branch": { "id": "id…", "name": "PM branch" },
  "map": null,
  "createdAt": "2026-12-14T08:00:00.000Z",
  "updatedAt": "2026-12-14T08:00:00.000Z"
}
```

**PUT `/restaurant/cashier-men/:id`**: Update cashier. Same answer as "Create cashier". roles takes only the keys of GET /cashier-men/permissions; an unknown one returns 400. The list sent replaces the old one, [] removes all, and leaving it out changes nothing. It works at once, without a new login.

Request:

```json
{
  "name": "أحمد إبراهيم المعدل",
  "roles": [
    "pos.drawer.cash_movement",
    "pos.order.cancel",
    "pos.order.refund",
    "pos.order.void",
    "pos.reports.view"
  ]
}
```

**PATCH `/restaurant/cashier-men/:id/toggle-status`**: Toggle cashier status.

Response:

```json
{ "id": "id…", "status": false }
```

**DELETE `/restaurant/cashier-men/:id`**: Delete cashier. Refused with CASHIER_HAS_SHIFTS once the cashier has worked a shift.

Response:

```json
{ "message": "Cashier deleted successfully" }
```

#### Shifts

**POST `/restaurant/shifts`**: Create shift. name, branchId, startTime and endTime are required. The answer has the older names from and to as well.

Request:

```json
{
  "name": "All day",
  "nameAr": "طول اليوم",
  "branchId": "branchId…",
  "startTime": "00:00",
  "endTime": "23:59",
  "maxStartTime": 30,
  "status": "active",
  "nameFr": null
}
```

Response:

```json
{
  "id": "id…",
  "restaurantId": "r1…",
  "branchId": "branchId…",
  "name": "All day",
  "nameAr": "طول اليوم",
  "nameFr": null,
  "from": "00:00:00",
  "to": "23:59:00",
  "maxStartTime": 30,
  "isTomorrow": false,
  "status": "active",
  "createdAt": "2026-12-14T08:00:00.000Z",
  "updatedAt": "2026-12-14T08:00:00.000Z",
  "startTime": "00:00",
  "endTime": "23:59",
  "branch": { "id": "id…", "name": "PM branch", "nameAr": null, "nameFr": null }
}
```

**GET `/restaurant/shifts`**: Get all shifts.

Response:

```json
{
  "data": [
    {
      "id": "id…",
      "restaurantId": "r1…",
      "branchId": "branchId…",
      "name": "All day",
      "nameAr": "طول اليوم",
      "nameFr": null,
      "from": "00:00:00",
      "to": "23:59:00",
      "maxStartTime": 30,
      "isTomorrow": false,
      "status": "active",
      "createdAt": "2026-12-14T08:00:00.000Z",
      "updatedAt": "2026-12-14T08:00:00.000Z",
      "startTime": "00:00",
      "endTime": "23:59",
      "branch": { "id": "id…", "name": "PM branch", "nameAr": null, "nameFr": null }
    }
  ],
  "pagination": { "page": 1, "limit": 10, "totalItems": 1, "totalPages": 1 }
}
```

**GET `/restaurant/shifts/branch/:branch_id`**: Get shifts of a branch. Same answer as "Get all shifts".

**GET `/restaurant/shifts/branches`**: Get branches.

Response:

```json
[ { "id": "id…", "name": "PM branch" } ]
```

**GET `/restaurant/shifts/:id`**: Get shift by id. Same answer as "Create shift".

**PUT `/restaurant/shifts/:id`**: Update shift. Same answer as "Create shift".

Request:

```json
{ "maxStartTime": 60 }
```

**PATCH `/restaurant/shifts/:id/toggle-status`**: Toggle shift status.

Response:

```json
{ "id": "id…", "status": "inactive" }
```

**POST `/restaurant/shifts/:id/close`**: Close the whole shift. Closes this shift of the branch for the day. No body. Refused with 409 CASHIERS_STILL_WORKING while any cashier still has this shift open; details.cashiers lists them with their open sessions. Each cashier closes their own sessions and shift first. Closing after the end time works too, and closes the last day the shift was worked. After it, no cashier can start this shift until its next day, and /bootstrap shows isClosed: true. It can not be undone. A user limited to one branch can only close shifts of that branch. The other fields are the same as in the POS report. Other refusals: 409 SHIFT_NOT_STARTED (no cashier has worked it) and 409 SHIFT_ALREADY_CLOSED (with closedAt).

Response:

```json
{
  "shiftId": "sh1…",
  "name": "Morning",
  "branchId": "b1…",
  "expectedEndAt": "2026-12-14T14:00:00.000Z",
  "closedAt": "2026-12-14T14:12:00.000Z",
  "closedBy": "u1…",
  "sessions": 2,
  "openingDifference": "0.00",
  "openingDifferenceType": "balanced",
  "expectedCash": "3500.00",
  "countedCash": "3485.00",
  "cashDifference": "15.00",
  "cashDifferenceType": "shortage",
  "sales": {
    "count": 42,
    "gross": "5180.00",
    "refunded": "80.00",
    "net": "5100.00",
    "discounts": "0.00",
    "tax": "0.00",
    "includedTax": "0.00",
    "serviceCharges": "0.00",
    "deliveryFees": "0.00",
    "platformDue": "0.00"
  },
  "byOrderType": [
    {
      "orderType": "takeaway",
      "count": 42,
      "gross": "5180.00",
      "refunded": "80.00",
      "net": "5100.00"
    }
  ],
  "byPlatform": [],
  "byFinancialAccount": [
    {
      "id": "fa1…",
      "name": "Cash - POS 1",
      "type": "cash",
      "payments": 42,
      "received": "5180.00",
      "refunded": "80.00",
      "net": "5100.00"
    }
  ],
  "refunds": { "count": 1, "amount": "80.00" },
  "voids": { "count": 0, "amount": "0.00" },
  "cancelled": { "count": 0, "amount": "0.00" },
  "openTables": { "count": 0, "amount": "0.00" },
  "uncollectedDelivery": { "orders": 0, "amount": "0.00" },
  "byCashier": [
    {
      "cashierManId": "cm1…",
      "name": "Ahmed",
      "sessions": 2,
      "openSessions": 0,
      "orders": 42,
      "sales": "5100.00",
      "openingDifference": "0.00",
      "openingDifferenceType": "balanced",
      "expectedCash": "3500.00",
      "countedCash": "3485.00",
      "cashDifference": "15.00",
      "cashDifferenceType": "shortage"
    }
  ]
}
```

**DELETE `/restaurant/shifts/:id`**: Delete shift. This answer is directly in data.

Response:

```json
{ "message": "Shift deleted successfully" }
```

#### Modules (Dine In, Takeaway, Delivery)

**GET `/restaurant/modules`**: Get modules.

Response:

```json
[
  {
    "type": "delivery",
    "name": "Delivery",
    "status": "active",
    "activeBranches": 1,
    "totalBranches": 1
  }
]
```

**PUT `/restaurant/modules/:type`**: Change a module in one branch. Same answer as "Get modules".

Request:

```json
{ "branchId": "branchId…", "status": "active" }
```

**PUT `/restaurant/modules/:type`**: Change a module in all branches. Same answer as "Get modules".

Request:

```json
{ "allBranches": true, "status": "active" }
```

#### Platforms (Talabat...)

**POST `/restaurant/group-modules`**: Create platform.

Request:

```json
{
  "groupName": "Talabat",
  "percentageType": "increase",
  "percentage": 15,
  "due": true,
  "status": "active",
  "icon": "data:image/png;base64,…"
}
```

Response:

```json
{
  "id": "id…",
  "restaurantId": "r1…",
  "groupName": "Talabat",
  "percentageType": "increase",
  "percentage": 15,
  "icon": null,
  "due": true,
  "status": "active",
  "createdAt": "2026-12-14T08:00:00.000Z",
  "updatedAt": "2026-12-14T08:00:00.000Z"
}
```

**GET `/restaurant/group-modules`**: Get all platforms. Filters: search, status, page, limit.

Response:

```json
{
  "data": [
    {
      "id": "id…",
      "restaurantId": "r1…",
      "groupName": "Talabat",
      "percentageType": "increase",
      "percentage": 15,
      "icon": null,
      "due": true,
      "status": "active",
      "createdAt": "2026-12-14T08:00:00.000Z",
      "updatedAt": "2026-12-14T08:00:00.000Z"
    }
  ],
  "pagination": { "page": 1, "limit": 20, "totalItems": 1, "totalPages": 1 }
}
```

**GET `/restaurant/group-modules/:id`**: Get platform by id. Same answer as "Create platform".

**PUT `/restaurant/group-modules/:id`**: Update platform. Same answer as "Create platform".

Request:

```json
{ "percentage": 20 }
```

**GET `/restaurant/group-modules/:id/due`**: Get what the platform owes. Filters for the order list only: from, to, page, limit.

Response:

```json
{
  "data": {
    "id": "gm1…",
    "groupName": "Talabat",
    "due": true,
    "totalOrders": 48,
    "totalAmount": "9600.00",
    "totalPaid": "6000.00",
    "totalRemaining": "3600.00",
    "orders": [
      {
        "id": "8c1e…",
        "orderNumber": "POS-8C1E40A1B2C3",
        "branchId": "b1…",
        "status": "completed",
        "totalAmount": "218.50",
        "createdAt": "2026-12-14T10:02:10.000Z",
        "paymentStatus": "due"
      }
    ]
  },
  "pagination": { "page": 1, "limit": 20, "totalItems": 1, "totalPages": 1 }
}
```

**POST `/restaurant/group-modules/:id/payments`**: Record a platform payment.

Request:

```json
{
  "amount": "100.00",
  "financialAccountId": "cardAccountId…",
  "reference": "TRX-88123",
  "note": "Weekly payment"
}
```

Response:

```json
{
  "id": "pay1…",
  "amount": "100.30",
  "financialAccountId": "fa4…",
  "reference": "TRX-90112",
  "totalOrders": 2,
  "totalAmount": "300.30",
  "totalPaid": "100.30",
  "totalRemaining": "200.00"
}
```

**DELETE `/restaurant/group-modules/:id`**: Delete platform. Refused with GROUP_MODULE_IN_USE once it has orders or payments. This answer is directly in data.

Response:

```json
{ "message": "Platform deleted successfully" }
```

#### Printers

**POST `/restaurant/printers`**: Create printer. type is network or usb. ip and port are for network. role is what it prints: kitchen (kitchen and void papers), receipt (receipts, checks and reports) or all (default). The server uses it to fill printerId in printJobs.

Request:

```json
{
  "name": "Kitchen printer",
  "type": "network",
  "role": "kitchen",
  "ip": "192.168.1.50",
  "port": 9100,
  "branchId": "branchId…"
}
```

Response:

```json
{
  "id": "id…",
  "restaurantId": "r1…",
  "branchId": "branchId…",
  "name": "Kitchen printer",
  "ip": "192.168.1.50",
  "port": 9100,
  "type": "network",
  "createdAt": "2026-12-14T08:00:00.000Z",
  "updatedAt": "2026-12-14T08:00:00.000Z",
  "role": "kitchen"
}
```

**GET `/restaurant/printers`**: Get all printers. Filters: search, branchId, type, role, page, limit, all=true.

Response:

```json
{
  "data": [
    {
      "id": "id…",
      "restaurantId": "r1…",
      "branchId": "branchId…",
      "name": "Kitchen printer",
      "ip": "192.168.1.50",
      "port": 9100,
      "type": "network",
      "createdAt": "2026-12-14T08:00:00.000Z",
      "updatedAt": "2026-12-14T08:00:00.000Z",
      "role": "kitchen"
    }
  ],
  "pagination": { "page": 1, "limit": 10, "total": 1, "pages": 1 }
}
```

**GET `/restaurant/printers/:id`**: Get printer by id. Same answer as "Create printer".

**PUT `/restaurant/printers/:id`**: Update printer. Same answer as "Create printer".

Request:

```json
{ "name": "Kitchen printer 1", "role": "kitchen" }
```

**DELETE `/restaurant/printers/:id`**: Delete printer. This answer is directly in data.

Response:

```json
{ "message": "Printer deleted successfully" }
```

#### Service Fees

**POST `/restaurant/service-fees`**: Create a service fee. amount, amountType, branchIds and modules are required. status is active when left out. amount is saved with 2 decimals. The names are optional, but send at least one so the admin can recognise the fee.

Request:

```json
{
  "name": "Service",
  "nameAr": "خدمة",
  "amount": 12,
  "amountType": "percentage",
  "modules": [ "dine_in" ],
  "branchIds": [ "b1…" ],
  "status": "active"
}
```

Response:

```json
{
  "id": "sf1…",
  "restaurantId": "r1…",
  "name": "Service",
  "nameAr": "خدمة",
  "nameFr": null,
  "amount": "12.00",
  "amountType": "percentage",
  "modules": [ "dine_in" ],
  "branchIds": [ "b1…" ],
  "branches": [ { "id": "b1…", "name": "Smouha", "nameAr": null, "nameFr": null } ],
  "status": "active",
  "createdAt": "2026-12-31T16:16:20.000Z",
  "updatedAt": "2026-12-31T16:16:20.000Z"
}
```

**GET `/restaurant/service-fees`**: List the service fees. Newest first, 10 per page. The list has no branches; open one fee to see them. name comes in the language of lang. all=true returns every fee in one page.

Response:

```json
[
  {
    "id": "sf1…",
    "name": "Service",
    "amount": "12.00",
    "amountType": "percentage",
    "modules": [ "dine_in" ],
    "status": "active",
    "createdAt": "2026-12-31T16:16:20.000Z",
    "updatedAt": "2026-12-31T16:16:20.000Z"
  }
]
```

**GET `/restaurant/service-fees/options`**: Data for the form. The active branches, the modules and the amount types to choose from.

Response:

```json
{
  "branches": [ { "id": "b1…", "name": "Smouha", "nameAr": null, "nameFr": null } ],
  "modules": [ "take_away", "dine_in", "delivery", "car", "all" ],
  "amountTypes": [ "percentage", "value" ]
}
```

**GET `/restaurant/service-fees/:id`**: One service fee. With the names of its branches.

Response:

```json
{
  "id": "sf1…",
  "restaurantId": "r1…",
  "name": "Service",
  "nameAr": "خدمة",
  "nameFr": null,
  "amount": "12.00",
  "amountType": "percentage",
  "modules": [ "dine_in" ],
  "branchIds": [ "b1…" ],
  "branches": [ { "id": "b1…", "name": "Smouha", "nameAr": null, "nameFr": null } ],
  "status": "active",
  "createdAt": "2026-12-31T16:16:20.000Z",
  "updatedAt": "2026-12-31T16:16:20.000Z"
}
```

**GET `/restaurant/service-fees/:id/branches`**: Branches of a service fee.

Response:

```json
[ { "id": "b1…", "name": "Smouha" } ]
```

**PUT `/restaurant/service-fees/:id`**: Update a service fee. Send only what changes. branchIds and modules replace the old lists.

Request:

```json
{ "amount": 10 }
```

Response:

```json
{
  "id": "sf1…",
  "restaurantId": "r1…",
  "name": "Service",
  "nameAr": "خدمة",
  "nameFr": null,
  "amount": "10.00",
  "amountType": "percentage",
  "modules": [ "dine_in" ],
  "branchIds": [ "b1…" ],
  "branches": [ { "id": "b1…", "name": "Smouha", "nameAr": null, "nameFr": null } ],
  "status": "active",
  "createdAt": "2026-12-31T16:16:20.000Z",
  "updatedAt": "2026-12-31T16:16:20.000Z"
}
```

**PATCH `/restaurant/service-fees/:id/toggle-status`**: Switch a service fee on or off. No body. It becomes the opposite of what it was.

Response:

```json
{ "id": "sf1…", "status": "inactive" }
```

**DELETE `/restaurant/service-fees/:id`**: Delete a service fee. Deletes it for good. To stop it for a while, switch it off instead. The answer has only a message.

### 3.4 Dine-in setup

Only for restaurants with tables.

#### Halls

**POST `/restaurant/halls`**: Create hall.

Request:

```json
{
  "name": "Main Hall",
  "nameAr": "الصالة الرئيسية",
  "nameFr": "Salle Principale",
  "branch_id": "branchId…",
  "lat": "30.0444",
  "lng": "31.2357",
  "status": true
}
```

Response:

```json
{
  "id": "id…",
  "restaurantId": "r1…",
  "branchId": "branchId…",
  "name": "Main Hall",
  "nameAr": "الصالة الرئيسية",
  "nameFr": "Salle Principale",
  "lat": "30.0444",
  "lng": "31.2357",
  "status": true,
  "createdAt": "2026-12-14T08:00:00.000Z",
  "updatedAt": "2026-12-14T08:00:00.000Z",
  "map": "https://maps.google.com/?q=30.0444,31.2357"
}
```

**GET `/restaurant/halls`**: Get all halls. Filters: search, branchId, status, page, limit, all=true.

Response:

```json
{
  "data": [
    {
      "id": "id…",
      "name": "Main Hall",
      "nameAr": "الصالة الرئيسية",
      "nameFr": "Salle Principale",
      "displayName": "Main Hall",
      "lat": "30.0444",
      "lng": "31.2357",
      "map": "https://maps.google.com/?q=30.0444,31.2357",
      "status": true,
      "branch": { "id": "id…", "name": "PM branch" },
      "createdAt": "2026-12-14T08:00:00.000Z",
      "updatedAt": "2026-12-14T08:00:00.000Z"
    }
  ],
  "pagination": { "page": 1, "limit": 10, "totalItems": 2, "totalPages": 1 }
}
```

**GET `/restaurant/halls/branches`**: Get branches.

Response:

```json
[ { "id": "id…", "name": "PM branch" } ]
```

**GET `/restaurant/halls/:id`**: Get hall by id.

Response:

```json
{
  "id": "id…",
  "name": "Main Hall",
  "nameAr": "الصالة الرئيسية",
  "nameFr": "Salle Principale",
  "displayName": "Main Hall",
  "lat": "30.0444",
  "lng": "31.2357",
  "map": "https://maps.google.com/?q=30.0444,31.2357",
  "status": true,
  "branch": { "id": "id…", "name": "PM branch" },
  "createdAt": "2026-12-14T08:00:00.000Z",
  "updatedAt": "2026-12-14T08:00:00.000Z"
}
```

**PUT `/restaurant/halls/:id`**: Update hall. Same answer as "Create hall".

Request:

```json
{ "name": "VIP Hall", "nameAr": "صالة كبار الزوار" }
```

**PATCH `/restaurant/halls/:id/toggle-status`**: Toggle hall status.

Response:

```json
{ "id": "id…", "status": false }
```

**DELETE `/restaurant/halls/:id`**: Delete hall. This answer is directly in data.

Response:

```json
{ "message": "Hall deleted successfully" }
```

**GET `/restaurant/halls/:id/layout`**: Get the hall drawing. Everything the drawing screen needs: the floor, the fixed elements, and all tables of the hall, also the switched off ones. layout of a table is null when it has no place yet. isDrawn is false before the first save.

Response:

```json
{
  "id": "h1…",
  "name": "Main hall",
  "branchId": "b1…",
  "isDrawn": true,
  "layout": {
    "width": 1000,
    "height": 600,
    "elements": [
      {
        "type": "door",
        "label": "Main door",
        "x": 440,
        "y": 590,
        "width": 120,
        "height": 10,
        "rotation": 0
      },
      {
        "type": "cashier",
        "label": null,
        "x": 20,
        "y": 20,
        "width": 160,
        "height": 50,
        "rotation": 0
      }
    ]
  },
  "tables": [
    {
      "id": "t5…",
      "number": "T5",
      "capacity": 4,
      "status": true,
      "layout": { "shape": "round", "x": 120, "y": 160, "width": 80, "height": 80, "rotation": 0 }
    },
    {
      "id": "t6…",
      "number": "T6",
      "capacity": 6,
      "status": true,
      "layout": {
        "shape": "rectangle",
        "x": 300,
        "y": 160,
        "width": 160,
        "height": 80,
        "rotation": 90
      }
    },
    { "id": "t7…", "number": "T7", "capacity": 2, "status": true, "layout": null }
  ]
}
```

**PUT `/restaurant/halls/:id/layout`**: Save the hall drawing. Saves the whole drawing or nothing. elements replaces the old list. A table that is not sent keeps its place, and layout null takes it off the drawing. shape is round, square or rectangle. type is wall, door, window, cashier, kitchen, bar, stairs, toilet, plant or other. The answer has the same keys as the GET, and can be sent back as it is. A table of another hall returns 400 TABLE_NOT_IN_HALL with tableIds. A user limited to one branch gets 403 for another branch.

Request:

```json
{
  "layout": {
    "width": 1000,
    "height": 600,
    "elements": [
      {
        "type": "door",
        "label": "Main door",
        "x": 440,
        "y": 590,
        "width": 120,
        "height": 10,
        "rotation": 0
      },
      {
        "type": "cashier",
        "label": null,
        "x": 20,
        "y": 20,
        "width": 160,
        "height": 50,
        "rotation": 0
      }
    ]
  },
  "tables": [
    {
      "id": "t5…",
      "layout": { "shape": "round", "x": 120, "y": 160, "width": 80, "height": 80, "rotation": 0 }
    },
    {
      "id": "t6…",
      "layout": {
        "shape": "rectangle",
        "x": 300,
        "y": 160,
        "width": 160,
        "height": 80,
        "rotation": 90
      }
    },
    { "id": "t7…", "layout": null }
  ]
}
```

Response:

```json
{
  "id": "h1…",
  "name": "Main hall",
  "branchId": "b1…",
  "isDrawn": true,
  "layout": {
    "width": 1000,
    "height": 600,
    "elements": [
      {
        "type": "door",
        "label": "Main door",
        "x": 440,
        "y": 590,
        "width": 120,
        "height": 10,
        "rotation": 0
      },
      {
        "type": "cashier",
        "label": null,
        "x": 20,
        "y": 20,
        "width": 160,
        "height": 50,
        "rotation": 0
      }
    ]
  },
  "tables": [
    {
      "id": "t5…",
      "number": "T5",
      "capacity": 4,
      "status": true,
      "layout": { "shape": "round", "x": 120, "y": 160, "width": 80, "height": 80, "rotation": 0 }
    },
    {
      "id": "t6…",
      "number": "T6",
      "capacity": 6,
      "status": true,
      "layout": {
        "shape": "rectangle",
        "x": 300,
        "y": 160,
        "width": 160,
        "height": 80,
        "rotation": 90
      }
    },
    { "id": "t7…", "number": "T7", "capacity": 2, "status": true, "layout": null }
  ]
}
```

#### Hall Tables

**POST `/restaurant/hall-tables`**: Create table.

Request:

```json
{ "tbl_number": "T-12", "capacity": 4, "hall_id": "hallId…", "status": true }
```

Response:

```json
{
  "id": "id…",
  "restaurantId": "r1…",
  "hallId": "hallId…",
  "tblNumber": "T-12",
  "capacity": 4,
  "qr": "https://…/qr.png",
  "occupied": false,
  "status": true,
  "createdAt": "2026-12-14T08:00:00.000Z",
  "updatedAt": "2026-12-14T08:00:00.000Z"
}
```

**GET `/restaurant/hall-tables`**: Get all tables. Filters: search, hallId, status, occupied, page, limit, all=true.

Response:

```json
{
  "data": [
    {
      "id": "id…",
      "tbl_number": "T-12",
      "capacity": 4,
      "qr": "https://…/qr.png",
      "occupied": false,
      "status": true,
      "hall": { "id": "id…", "name": "VIP Hall", "branch_id": "branch_id…" },
      "map": "https://maps.google.com/?q=30.0444,31.2357",
      "createdAt": "2026-12-14T08:00:00.000Z",
      "updatedAt": "2026-12-14T08:00:00.000Z"
    }
  ],
  "pagination": { "page": 1, "limit": 10, "totalItems": 4, "totalPages": 1 }
}
```

**GET `/restaurant/hall-tables/halls`**: Get halls.

Response:

```json
[ { "id": "id…", "name": "VIP Hall" } ]
```

**GET `/restaurant/hall-tables/:id`**: Get table by id.

Response:

```json
{
  "id": "id…",
  "tbl_number": "T-12",
  "capacity": 4,
  "qr": "https://…/qr.png",
  "occupied": false,
  "status": true,
  "hall": { "id": "id…", "name": "VIP Hall", "branch_id": "branch_id…" },
  "map": "https://maps.google.com/?q=30.0444,31.2357",
  "createdAt": "2026-12-14T08:00:00.000Z",
  "updatedAt": "2026-12-14T08:00:00.000Z"
}
```

**PUT `/restaurant/hall-tables/:id`**: Update table. Same answer as "Create table". Moving a table to another hall takes it off the drawing.

Request:

```json
{ "tbl_number": "T-15", "capacity": 6 }
```

**PATCH `/restaurant/hall-tables/:id/toggle-status`**: Toggle table status.

Response:

```json
{ "id": "id…", "status": false }
```

**PATCH `/restaurant/hall-tables/:id/toggle-occupied`**: Toggle table occupied. Refused while a POS order is open on the table.

Response:

```json
{ "id": "id…", "occupied": true }
```

**DELETE `/restaurant/hall-tables/:id`**: Delete table. This answer is directly in data.

Response:

```json
{ "message": "Hall table deleted successfully" }
```

#### Captains

**POST `/restaurant/captain-orders`**: Create captain.

Request:

```json
{
  "name": "محمد علي",
  "user_name": "captain_01005550147",
  "phone": "01005550147",
  "password": "••••••",
  "branch_id": "branchId…",
  "hall_ids": [ "hallId…" ],
  "status": true,
  "image": null
}
```

Response:

```json
{
  "id": "id…",
  "restaurantId": "r1…",
  "branchId": "branchId…",
  "name": "محمد علي",
  "userName": "captain_karim",
  "phone": "01005550147",
  "image": null,
  "hallIds": [ "hallIds…" ],
  "status": true,
  "createdAt": "2026-12-14T08:00:00.000Z",
  "updatedAt": "2026-12-14T08:00:00.000Z",
  "hall_ids": [ "hall_ids…" ],
  "halls": [
    {
      "id": "id…",
      "name": "VIP Hall",
      "nameAr": "صالة كبار الزوار",
      "nameFr": "Salle Principale"
    }
  ]
}
```

**GET `/restaurant/captain-orders`**: Get all captains. Filters: search, branchId, status, page, limit, all=true.

Response:

```json
{
  "data": [
    {
      "id": "id…",
      "name": "محمد علي",
      "user_name": "captain_karim",
      "phone": "01005550147",
      "image": null,
      "hall_ids": [ "hall_ids…" ],
      "status": true,
      "branch": { "id": "id…", "name": "PM branch" },
      "map": null,
      "createdAt": "2026-12-14T08:00:00.000Z",
      "updatedAt": "2026-12-14T08:00:00.000Z"
    }
  ],
  "pagination": { "page": 1, "limit": 10, "totalItems": 1, "totalPages": 1 }
}
```

**GET `/restaurant/captain-orders/branches`**: Get branches.

Response:

```json
[ { "id": "id…", "name": "PM branch" } ]
```

**GET `/restaurant/captain-orders/halls`**: Get halls of a branch.

Response:

```json
[
  {
    "id": "id…",
    "branchId": "branchId…",
    "name": "VIP Hall",
    "nameAr": "صالة كبار الزوار",
    "nameFr": "Salle Principale"
  }
]
```

**GET `/restaurant/captain-orders/:id/halls`**: Get captain's halls.

Response:

```json
[
  {
    "id": "id…",
    "name": "VIP Hall",
    "nameAr": "صالة كبار الزوار",
    "nameFr": "Salle Principale",
    "status": true
  }
]
```

**GET `/restaurant/captain-orders/:id`**: Get captain by id.

Response:

```json
{
  "id": "id…",
  "name": "محمد علي",
  "user_name": "captain_karim",
  "phone": "01005550147",
  "image": null,
  "hallIds": [ "hallIds…" ],
  "hall_ids": [ "hall_ids…" ],
  "halls": [
    {
      "id": "id…",
      "name": "VIP Hall",
      "nameAr": "صالة كبار الزوار",
      "nameFr": "Salle Principale",
      "status": true
    }
  ],
  "status": true,
  "branch": { "id": "id…", "name": "PM branch" },
  "map": null,
  "createdAt": "2026-12-14T08:00:00.000Z",
  "updatedAt": "2026-12-14T08:00:00.000Z"
}
```

**PUT `/restaurant/captain-orders/:id`**: Update captain.

Request:

```json
{ "name": "محمد علي المعدل", "hall_ids": [ "hallId…" ] }
```

Response:

```json
{
  "id": "id…",
  "restaurantId": "r1…",
  "branchId": "branchId…",
  "name": "محمد علي المعدل",
  "userName": "captain_karim",
  "phone": "01005550147",
  "image": null,
  "hallIds": [ "hallIds…" ],
  "status": true,
  "createdAt": "2026-12-14T08:00:00.000Z",
  "updatedAt": "2026-12-14T08:00:00.000Z",
  "hall_ids": [ "hall_ids…" ],
  "halls": [
    {
      "id": "id…",
      "name": "VIP Hall",
      "nameAr": "صالة كبار الزوار",
      "nameFr": "Salle Principale",
      "status": true
    }
  ]
}
```

**PATCH `/restaurant/captain-orders/:id/toggle-status`**: Toggle captain status.

Response:

```json
{ "id": "id…", "status": false }
```

**DELETE `/restaurant/captain-orders/:id`**: Delete captain. This answer is directly in data.

Response:

```json
{ "message": "Captain order deleted successfully" }
```

### 3.5 Menu extras

Notes, offers and bundles shown on the POS.

#### Note Groups

**POST `/pos/notes`**: Create note group.

Request:

```json
{
  "name": "Cooking",
  "nameAr": "درجة السواء",
  "status": "active",
  "noteItems": [
    { "name": "Well done", "nameAr": "مستوي جيدًا" },
    { "name": "Medium", "nameAr": "وسط" }
  ],
  "nameFr": null
}
```

Response:

```json
{
  "id": "id…",
  "restaurantId": "r1…",
  "name": "Cooking",
  "nameAr": "درجة السواء",
  "nameFr": null,
  "status": "active",
  "createdAt": "2026-12-14T08:00:00.000Z",
  "updatedAt": "2026-12-14T08:00:00.000Z",
  "items": [
    {
      "id": "id…",
      "restaurantId": "r1…",
      "group_note_id": "group_note_id…",
      "name": "Well done",
      "nameAr": "مستوي جيدًا",
      "nameFr": null,
      "status": "active"
    }
  ]
}
```

**GET `/pos/notes`**: Get all note groups. Filters: search, status, page, limit.

Response:

```json
{
  "data": [ { "id": "id…", "name": "Cooking", "status": "active" } ],
  "pagination": { "total": 1, "page": 1, "limit": 20, "totalPages": 1 }
}
```

**GET `/pos/notes/:id`**: Get note group by id.

Response:

```json
{
  "id": "id…",
  "restaurantId": "r1…",
  "name": "Cooking",
  "nameAr": "درجة السواء",
  "nameFr": null,
  "status": "active",
  "createdAt": "2026-12-14T08:00:00.000Z",
  "updatedAt": "2026-12-14T08:00:00.000Z",
  "items": [
    {
      "id": "id…",
      "restaurantId": "r1…",
      "group_note_id": "group_note_id…",
      "name": "Well done",
      "nameAr": "مستوي جيدًا",
      "nameFr": null,
      "status": "active",
      "createdAt": "2026-12-14T08:00:00.000Z",
      "updatedAt": "2026-12-14T08:00:00.000Z"
    }
  ],
  "linkedFoodsCount": 0
}
```

**PUT `/pos/notes/:id`**: Update note group.

Request:

```json
{ "name": "Cooking level" }
```

Response:

```json
{
  "id": "id…",
  "restaurantId": "r1…",
  "name": "Cooking level",
  "nameAr": "درجة السواء",
  "nameFr": null,
  "status": "active",
  "createdAt": "2026-12-14T08:00:00.000Z",
  "updatedAt": "2026-12-14T08:00:00.000Z",
  "items": [
    {
      "id": "id…",
      "restaurantId": "r1…",
      "group_note_id": "group_note_id…",
      "name": "Well done",
      "nameAr": "مستوي جيدًا",
      "nameFr": null,
      "status": "active",
      "createdAt": "2026-12-14T08:00:00.000Z",
      "updatedAt": "2026-12-14T08:00:00.000Z"
    }
  ]
}
```

**POST `/pos/notes/assign-food`**: Assign note group to a food.

Request:

```json
{ "food_id": "foodId…", "note_group_id": "noteGroupId…" }
```

Response:

```json
{
  "id": "id…",
  "name": "Burger",
  "nameAr": "",
  "nameFr": "",
  "group_note_id": "group_note_id…",
  "noteGroup": {
    "id": "id…",
    "restaurantId": "r1…",
    "name": "Cooking level",
    "nameAr": "درجة السواء",
    "nameFr": null,
    "status": "active",
    "createdAt": "2026-12-14T08:00:00.000Z",
    "updatedAt": "2026-12-14T08:00:00.000Z",
    "items": []
  }
}
```

**PATCH `/pos/notes/:id/toggle-status`**: Toggle note group status.

Response:

```json
{ "id": "id…", "status": "inactive" }
```

**DELETE `/pos/notes/:id`**: Delete note group. This answer is directly in data.

Response:

```json
{ "message": "Note group deleted successfully" }
```

#### Note Items

**POST `/pos/notes-items`**: Create note item.

Request:

```json
{
  "group_note_id": "noteGroupId…",
  "name": "Rare",
  "nameAr": "نصف سواء",
  "status": "active",
  "nameFr": null
}
```

Response:

```json
{
  "id": "id…",
  "restaurantId": "r1…",
  "group_note_id": "group_note_id…",
  "name": "Rare",
  "nameAr": "نصف سواء",
  "nameFr": null,
  "status": "active",
  "createdAt": "2026-12-14T08:00:00.000Z",
  "updatedAt": "2026-12-14T08:00:00.000Z",
  "group": {
    "id": "id…",
    "name": "Cooking level",
    "nameAr": "درجة السواء",
    "nameFr": null,
    "status": "active"
  }
}
```

**GET `/pos/notes-items`**: Get all note items. Filters: group_note_id, search, status, lang, page, limit.

Response:

```json
{
  "data": [
    {
      "id": "id…",
      "name": "Well done",
      "group_note_id": "group_note_id…",
      "status": "active"
    }
  ],
  "pagination": { "total": 3, "page": 1, "limit": 20, "totalPages": 1 }
}
```

**GET `/pos/notes-items/group/:group_id`**: Get items of a group. Same answer as "Get all note items".

**GET `/pos/notes-items/:id`**: Get note item by id. Same answer as "Create note item".

**PUT `/pos/notes-items/:id`**: Update note item. Same answer as "Create note item".

Request:

```json
{ "name": "Blue rare" }
```

**PATCH `/pos/notes-items/:id/toggle-status`**: Toggle note item status.

Response:

```json
{ "id": "id…", "status": "inactive" }
```

**DELETE `/pos/notes-items/:id`**: Delete note item. This answer is directly in data.

Response:

```json
{ "message": "Note item deleted successfully" }
```

#### Food Offers

**GET `/pos/offers/available-foods`**: Get foods without an offer.

Response:

```json
{
  "data": [ { "foodId": "foodId…", "id": "id…", "name": "Burger", "price": "90.00", "image": "…" } ],
  "pagination": { "page": 1, "limit": 20, "totalItems": 1, "totalPages": 1 }
}
```

**POST `/pos/offers`**: Create offer. offer_days are English day names. Times are Cairo time. This answer is directly in data.

Request:

```json
{
  "foodId": "foodId…",
  "offer_price": 75,
  "offer_days": [ "friday", "saturday" ],
  "offer_start": "12:00",
  "offer_end": "18:00"
}
```

Response:

```json
{
  "message": "Offer created successfully",
  "foodId": "foodId…",
  "id": "id…",
  "name": "Burger",
  "offer_price": "75",
  "offer_days": [ "friday", "saturday" ],
  "offer_start": "12:00",
  "offer_end": "18:00"
}
```

**GET `/pos/offers`**: Get all offers. Filters: search, lang, page, limit, all=true.

Response:

```json
{
  "data": [
    {
      "foodId": "foodId…",
      "id": "id…",
      "name": "Burger",
      "offer_price": "75.00",
      "offer_days": [ "friday", "saturday" ],
      "offer_start": "12:00:00",
      "offer_end": "18:00:00"
    }
  ],
  "pagination": { "page": 1, "limit": 10, "totalItems": 1, "totalPages": 1 }
}
```

**GET `/pos/offers/:foodId`**: Get offer by food. This answer is directly in data.

Response:

```json
{
  "foodId": "foodId…",
  "id": "id…",
  "name": "Burger",
  "offer_price": "75.00",
  "offer_days": [ "friday", "saturday" ],
  "offer_start": "12:00:00",
  "offer_end": "18:00:00"
}
```

**PUT `/pos/offers/:foodId`**: Update offer. This answer is directly in data. Same answer as "Create offer".

Request:

```json
{
  "offer_price": 70,
  "offer_days": [ "friday" ],
  "offer_start": "12:00",
  "offer_end": "20:00"
}
```

**DELETE `/pos/offers/:foodId`**: Delete offer. This answer is directly in data.

Response:

```json
{ "message": "Food offer removed successfully", "foodId": "foodId…" }
```

#### Bundles

**POST `/restaurant/bundles`**: Create bundle. module is any of pos, web, app. Each food can also have variations [{ variationId, optionIds }] and addonIds.

Request:

```json
{
  "name": "Family box",
  "nameAr": "بوكس العائلة",
  "startDate": "2026-12-01",
  "endDate": "2027-12-31",
  "price": 250,
  "module": [ "pos" ],
  "branchIds": [ "branchId…" ],
  "foods": [ { "foodId": "foodId…", "quantity": 2 } ],
  "status": "active",
  "nameFr": null,
  "image": null
}
```

Response:

```json
{
  "id": "id…",
  "restaurantId": "r1…",
  "name": "Family box",
  "nameAr": "بوكس العائلة",
  "nameFr": null,
  "image": null,
  "startDate": "2026-12-14T08:00:00.000Z",
  "endDate": "2026-12-14T08:00:00.000Z",
  "price": "250.00",
  "foodIds": [ "foodIds…" ],
  "branchIds": [ "branchIds…" ],
  "module": [ "pos" ],
  "status": "active",
  "createdAt": "2026-12-14T08:00:00.000Z",
  "updatedAt": "2026-12-14T08:00:00.000Z",
  "branches": [ { "id": "id…", "name": "PM branch", "nameAr": null, "nameFr": null } ],
  "foods": [
    {
      "id": "id…",
      "foodId": "foodId…",
      "name": "Burger",
      "nameAr": null,
      "nameFr": null,
      "price": "90.00",
      "image": "…",
      "quantity": 2,
      "variations": [],
      "addons": [],
      "addonIds": []
    }
  ]
}
```

**GET `/restaurant/bundles`**: Get all bundles.

Response:

```json
{
  "data": [
    {
      "id": "id…",
      "image": null,
      "startDate": "2026-12-14T08:00:00.000Z",
      "endDate": "2026-12-14T08:00:00.000Z",
      "price": "250.00",
      "module": [ "pos" ],
      "status": "active",
      "name": "Family box"
    }
  ],
  "pagination": { "page": 1, "limit": 10, "totalItems": 1, "totalPages": 1 }
}
```

**GET `/restaurant/bundles/branches`**: Get branches.

Response:

```json
[ { "id": "id…", "name": "PM branch" } ]
```

**GET `/restaurant/bundles/foods`**: Get foods.

Response:

```json
{
  "data": [
    {
      "id": "id…",
      "name": "Burger",
      "nameAr": "",
      "nameFr": "",
      "price": "90.00",
      "image": "…",
      "variations": [],
      "addons": []
    }
  ],
  "pagination": { "page": 1, "limit": 1, "totalItems": 1, "totalPages": 1 }
}
```

**GET `/restaurant/bundles/:id`**: Get bundle by id. Same answer as "Create bundle".

**GET `/restaurant/bundles/:id/branches`**: Get bundle branches.

Response:

```json
[ { "id": "id…", "name": "PM branch" } ]
```

**GET `/restaurant/bundles/:id/foods`**: Get bundle foods.

Response:

```json
[
  {
    "id": "id…",
    "foodId": "foodId…",
    "name": "Burger",
    "nameAr": null,
    "nameFr": null,
    "price": "90.00",
    "image": "…",
    "quantity": 2,
    "variations": [],
    "addons": [],
    "addonIds": []
  }
]
```

**PUT `/restaurant/bundles/:id`**: Update bundle. Same answer as "Create bundle".

Request:

```json
{ "price": 240 }
```

**PATCH `/restaurant/bundles/:id/toggle-status`**: Toggle bundle status.

Response:

```json
{ "id": "id…", "status": "inactive" }
```

**DELETE `/restaurant/bundles/:id`**: Delete bundle. This answer is directly in data.

Response:

```json
{ "message": "Bundle deleted successfully" }
```

### 3.6 Expenses

Money paid out of an account.

#### Expense Categories

**POST `/restaurant/expense-categories`**: Create expense category. This answer is directly in data.

Request:

```json
{ "name": "Cleaning", "arName": "نظافة" }
```

Response:

```json
{ "message": "Expense category created successfully" }
```

**GET `/restaurant/expense-categories`**: Get all expense categories.

Response:

```json
[
  {
    "id": "id…",
    "restaurantid": "r1…",
    "name": "Cleaning",
    "arName": "نظافة",
    "createdAt": "2026-12-14T08:00:00.000Z",
    "updatedAt": "2026-12-14T08:00:00.000Z"
  }
]
```

**GET `/restaurant/expense-categories/:id`**: Get expense category by id.

Response:

```json
{
  "id": "id…",
  "restaurantid": "r1…",
  "name": "Cleaning",
  "arName": "نظافة",
  "createdAt": "2026-12-14T08:00:00.000Z",
  "updatedAt": "2026-12-14T08:00:00.000Z"
}
```

**PUT `/restaurant/expense-categories/:id`**: Update expense category. This answer is directly in data.

Request:

```json
{ "name": "Cleaning supplies", "arName": "أدوات نظافة" }
```

Response:

```json
{ "message": "Expense category updated successfully" }
```

**DELETE `/restaurant/expense-categories/:id`**: Delete expense category. This answer is directly in data.

Response:

```json
{ "message": "Expense category deleted successfully" }
```

#### Expenses

**POST `/restaurant/expenses`**: Create expense. This answer is directly in data.

Request:

```json
{
  "name": "Tissues",
  "amount": "20.00",
  "categoryId": "expenseCategoryId…",
  "cashierId": "cashPointId…",
  "financialAccountId": "cashAccountId…",
  "note": "For the hall",
  "shiftId": null
}
```

Response:

```json
{ "message": "Expense created successfully" }
```

**GET `/restaurant/expenses/select`**: Get categories and accounts for select.

Response:

```json
{
  "expensecategories": [
    {
      "id": "id…",
      "restaurantid": "r1…",
      "name": "Cleaning supplies",
      "arName": "أدوات نظافة",
      "createdAt": "2026-12-14T08:00:00.000Z",
      "updatedAt": "2026-12-14T08:00:00.000Z"
    }
  ],
  "financialAccounts": [
    {
      "id": "id…",
      "name": "Visa machine 1",
      "restaurantId": "r1…",
      "branchId": "branchId…",
      "isActive": true,
      "imageUrl": null,
      "balance": "0.00",
      "in_POS": true,
      "type": "card",
      "createdAt": "2026-12-14T08:00:00.000Z",
      "updatedAt": "2026-12-14T08:00:00.000Z"
    }
  ]
}
```

**GET `/restaurant/expenses`**: Get all expenses.

Response:

```json
[
  {
    "expensses": {
      "id": "id…",
      "restrauntid": "r1…",
      "name": "Tissues",
      "amount": "20.00",
      "categoryId": "categoryId…",
      "shiftId": null,
      "cashierId": "cashierId…",
      "cashiermanId": "cashiermanId…",
      "note": "For the hall",
      "financialAccountId": "financialAccou…",
      "createdAt": "2026-12-14T08:00:00.000Z",
      "updatedAt": "2026-12-14T08:00:00.000Z"
    },
    "FinancialAccounts": {
      "id": "id…",
      "name": "Cash - Front counter",
      "restaurantId": "r1…",
      "branchId": "branchId…",
      "isActive": true,
      "imageUrl": null,
      "balance": "480.00",
      "in_POS": true,
      "type": "cash",
      "createdAt": "2026-12-14T08:00:00.000Z",
      "updatedAt": "2026-12-14T08:00:00.000Z"
    }
  }
]
```

**GET `/restaurant/expenses/:id`**: Get expense by id.

Response:

```json
{
  "expensses": {
    "id": "id…",
    "restrauntid": "r1…",
    "name": "Tissues",
    "amount": "20.00",
    "categoryId": "categoryId…",
    "shiftId": null,
    "cashierId": "cashierId…",
    "cashiermanId": "cashiermanId…",
    "note": "For the hall",
    "financialAccountId": "financialAccou…",
    "createdAt": "2026-12-14T08:00:00.000Z",
    "updatedAt": "2026-12-14T08:00:00.000Z"
  },
  "FinancialAccounts": {
    "id": "id…",
    "name": "Cash - Front counter",
    "restaurantId": "r1…",
    "branchId": "branchId…",
    "isActive": true,
    "imageUrl": null,
    "balance": "480.00",
    "in_POS": true,
    "type": "cash",
    "createdAt": "2026-12-14T08:00:00.000Z",
    "updatedAt": "2026-12-14T08:00:00.000Z"
  }
}
```

**PUT `/restaurant/expenses/:id`**: Update expense. This answer is directly in data.

Request:

```json
{
  "name": "Tissues",
  "amount": "25.00",
  "categoryId": "expenseCategoryId…",
  "cashierId": "cashPointId…",
  "financialAccountId": "cashAccountId…"
}
```

Response:

```json
{ "message": "Expense updated successfully" }
```

**DELETE `/restaurant/expenses/:id`**: Delete expense. This answer is directly in data.

Response:

```json
{ "message": "Expense deleted successfully" }
```

## PART 4: ERRORS

| **HTTP** | **Reason** | **When** | **Panel should** |
|---|---|---|---|
| 400 | `TABLE_NOT_IN_HALL` | Saving a hall drawing with a table of another hall. details has tableIds | Load the drawing again |
| 409 | `CASHIERS_STILL_WORKING` | Closes a whole shift while cashiers are still working in it. Lists them with their open sessions | Show the list; each cashier closes their own shift |
| 409 | `SHIFT_ALREADY_CLOSED` | The whole shift was already closed for that day | Show closedAt |
| 409 | `POS_ORDER` | The admin panel tried to change the status of a POS order | Change it from the POS |
| 400 | `USER_NAME_EXISTS` | UserName belongs to another cashier | Ask for another one |
| 400 | `EMAIL_EXISTS` | Email belongs to another cashier | Ask for another one |
| 409 | `NAME_EXISTS` | A platform with this name exists | Use another name |
| 409 | `LAST_ACTIVE_MODULE` | Closing the last open module of a branch (lists the branches) | Keep one module open |
| 409 | `GROUP_MODULE_IN_USE` | Deleting a platform with orders or payments | Make it inactive |
| 409 | `PAYMENT_EXCEEDS_DUE` | Platform payment above what it owes | Show totalRemaining |
| 409 | `POS_SESSION_OPEN` | Changing a POS while a cashier has a session on it | Close the session first |
| 409 | `POS_HAS_MOVEMENTS` | Deleting or moving a POS with cash movements | Deactivate it |
| 409 | `CASHIER_HAS_SHIFTS` | Deleting a cashier who worked shifts | Deactivate the account |
| 409 | `ACCOUNT_IN_USE` | The account is already the cash account of a POS | Choose another account |
| 400 | `ACCOUNT_TYPE_MISSING` | Linking an account that has no type | Set its type first |
| 400 | `CASH_ACCOUNT_NOT_SHAREABLE` | Linking a cash account to another POS | Link card, wallet or bank accounts only |
| 409 | `ALREADY_OWN_ACCOUNT` | The POS already has its own cash account | Nothing to do |
| 409 | `BALANCE_READ_ONLY` | Editing a balance directly | Use the balance adjustment |
| 400 | `PHONE_EXISTS` | Phone belongs to another cashier | Ask for another one |
| 409 | `SHIFT_NOT_STARTED` | Closing a whole shift that no cashier has worked | Nothing to close |
| 409 | `ACCOUNT_SHARED` | This POS shares its cash account with another POS | Give it its own with POST /cashiers/:id/cash-account |
| 409 | `INSUFFICIENT_BALANCE` | The account holds less than the amount | Lower the amount |

## PART 5: DECISIONS

1. Login takes one `identifier`: phone, `userName` or email. Each is unique across all restaurants.
2. Many cashiers can work the same shift, each with their own cash.
3. A POS has one open session at a time, so two cashiers never share a drawer. A second one gets `CASH_POINT_IN_USE`.
4. `percentageType` is `increase` or `decrease`, and `due` is an on/off switch on each platform.
5. Modules are switched in one branch, or in all branches at once.
6. POS orders have their own daily number (1, 2, 3…), separate from online orders.
7. Online and POS orders stay in one `orders` table. What only a POS order has is in `pos_order_details`, one row per POS order.
8. In the daily and products reports, an order counts when it was made and money when it was received. A shift counts whole, in the day it started.
