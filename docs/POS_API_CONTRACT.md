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
| `X-Device-Id` | terminal id | Optional. The server does not use it yet |
| `X-Session-Id` | session id | Checkout, dine-in order create, payments, refunds and cash collection, when the cashier has more than one open session |
| `Idempotency-Key` | a new UUID | Checkout, dine-in order create, payments, refunds, cash collection. Repeating the same key never charges twice |

#### 0.3 Response and error format

```json
{ "success": true, "data": { "message": "Orders fetched successfully", "data": {} } }
```

**Examples in this document show what is inside `data.data`.** Two exceptions put their fields directly in `data`: `POST /auth/login`, and the admin endpoints marked that way. A list has `pagination` next to it, inside `data`. A new record returns 201, everything else 200.

```json
{
  "success": false,
  "error": { "code": 409, "message": "Table T5 is already occupied", "details": { "reason": "TABLE_OCCUPIED" } }
}
```

The app shows `message` to the cashier and uses `details.reason` in its code. A failed validation returns 400 with `details` as a list: `[{ "field": "email", "message": "Invalid email" }]`. Lists return `{ "message": "…", "data": [], "pagination": { "page": 1, "limit": 20, "totalItems": 134, "totalPages": 7 } }`.

#### 0.4 Rules

- **Money** is text with 2 decimals, such as `"125.50"`. The only exception is `cash` on the POS in the admin panel, which is a number.
- **The server calculates every price.** The app only shows the totals it receives.
- **Caching.** The server keeps the menu in Redis and builds it again after an admin change. Bootstrap is read fresh on every call. `version` in the menu changes only when its content changes.
- **Restaurant and branch** come from the token. The POS app never sends them.

## PART 1: STATUS RULES

#### 1.1 Order status

| **From** | **Takeaway** | **Delivery** | **Dine-in** |
|---|---|---|---|
| `open` | — | — | billing, completed (paid), merged, cancelled |
| `billing` | — | — | open (items changed), completed (paid), merged, cancelled |
| `accepted` | preparing, cancelled | preparing, cancelled | — |
| `preparing` | ready, cancelled | ready, cancelled | — |
| `ready` | completed (must be paid) | out_for_delivery, cancelled | — |
| `out_for_delivery` | — | delivered, cancelled | — |
| `delivered` | — | completed (collect-cash). Prepaid orders skip to completed | — |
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

**Everything in this part is built.** Run `add_pos_cash_accounts.sql`, then `add_pos_admin_setup.sql`, then `add_cashier_login.sql`, then `add_pos_shifts_sessions.sql`, then `add_pos_carts_orders.sql`, then `add_pos_delivery.sql`, then `add_pos_dine_in.sql`, then `add_pos_order_details.sql`, then `add_shift_closings.sql`, then `add_pos_cart_kitchen.sql`, before starting the new code.

### 2.1 Cashiers who log in: `/cashier-men`

Full CRUD: `GET`, `POST`, `GET /:id`, `PUT /:id`, `DELETE /:id`. Also `PATCH /:id/toggle-status`.

```json
{ "name": "Ahmed Ali", "email": "ahmed@example.com", "password": "••••••", "phone": "0100 555 0147", "branchId": "b1…", "status": true }
```

If you don't send a `userName`, the server generates one (example `ahmed4821`).

The cashier logs in with the phone, `userName` or email, so each is **unique across all restaurants**. A repeated value returns 400 with `details.reason`: `PHONE_EXISTS`, `USER_NAME_EXISTS` or `EMAIL_EXISTS`. A `userName` must contain a letter and can't contain `@`. A phone is digits only; spaces and dashes are removed.

### 2.2 Shifts: `/shifts`

Full CRUD plus `PATCH /:id/toggle-status`, and `POST /:id/close` to close the whole shift for the day once every cashier has closed theirs. The older names `from` and `to` still work.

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
| GET `/pos-orders` | POS orders only, read only. Also `/pos-orders/numbers`, `/pos-orders/:id` and `/pos-orders/:id/invoice` (PDF). `/order` now lists online orders only |
| GET `/report/pos` | POS sales and cash differences by branch, POS, cashier, day, order type, platform and account. Filters: `startDate`, `endDate`, `branchId`, `cashierId` (POS), `cashierManId`, `shiftId`. Default: today |

### 2.8 Every admin endpoint with all its keys

These use the admin token. Paths are relative to `/api`. Requests and answers come from test runs; a few come from the code.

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

**POST `/restaurant/cashier-men`**: Create cashier. phone, password and branch_id are required. branchId and user_name work too. roles are the POS permissions. report_perimission (spelled this way in the API) is unactive, financial or all_reports. image is base64.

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

**PUT `/restaurant/cashier-men/:id`**: Update cashier. Same answer as "Create cashier".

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

**PUT `/restaurant/hall-tables/:id`**: Update table. Same answer as "Create table".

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

#### Printers

**POST `/restaurant/printers`**: Create printer. type is network or usb. ip and port are for network.

Request:

```json
{
  "name": "Kitchen printer",
  "type": "network",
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
  "updatedAt": "2026-12-14T08:00:00.000Z"
}
```

**GET `/restaurant/printers`**: Get all printers. Filters: search, branchId, type, page, limit, all=true.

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
      "updatedAt": "2026-12-14T08:00:00.000Z"
    }
  ],
  "pagination": { "page": 1, "limit": 10, "total": 1, "pages": 1 }
}
```

**GET `/restaurant/printers/:id`**: Get printer by id. Same answer as "Create printer".

**PUT `/restaurant/printers/:id`**: Update printer. Same answer as "Create printer".

Request:

```json
{ "name": "Kitchen printer 1" }
```

**DELETE `/restaurant/printers/:id`**: Delete printer. This answer is directly in data.

Response:

```json
{ "message": "Printer deleted successfully" }
```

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

#### POS Orders

**GET `/restaurant/pos-orders`**: POS orders. Orders made on the POS only, newest first. Read only: the cashier changes them on the POS. GET /restaurant/order, its status lists, numbers and report-pdf now have online orders only; source=pos still shows POS orders there. Uses the order read permission. Filters: status (POS statuses, with commas), orderType, paymentStatus, branchId, cashPointId, cashierManId, sessionId, tableId, groupModuleId, deliveryManId, search, from, to, page, limit. The answer also has pagination.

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

**GET `/restaurant/pos-orders/numbers`**: POS order numbers. Takes the same filters.

Response:

```json
{
  "totalOrders": 61,
  "statusCounts": { "completed": 55, "open": 4, "billing": 2 },
  "typeCounts": { "takeaway": 42, "delivery": 9, "dine_in": 10 }
}
```

**GET `/restaurant/pos-orders/:id`**: POS order details. The Order object of the POS, plus these names.

Response:

```json
{
  "branch": { "id": "b1…", "name": "Nasr City", "nameAr": "مدينة نصر" },
  "cashier": { "id": "cm1…", "name": "Ahmed" },
  "cashPoint": { "id": "c1…", "name": "POS 1" },
  "platform": null
}
```

**GET `/restaurant/pos-orders/:id/invoice`**: POS order receipt (PDF). The same receipt that the cashier prints. Query: lang (ar by default, or en) and checkId. The answer is the PDF file.

## PART 3: POS ENDPOINTS (`/api/pos`)

**Built:** Auth, bootstrap, menu, shift, sessions, takeaway, delivery and dine-in from start to end: customers, carts, checkout, tables, kitchen rounds, voids, split bills, payments, drivers, cash collection, cancel, refund, print and reports. Each endpoint below that is still marked new is not built: manual discount.

### 3.0 Shared objects

**Cart object**

```json
{
  "id": "ct1…",
  "label": null,
  "holdLabel": null,
  "version": 1,
  "status": "active",
  "orderStatus": null,
  "dailyOrderNumber": null,
  "orderType": "takeaway",
  "groupModuleId": null,
  "customer": null,
  "addressId": null,
  "address": null,
  "couponCode": "WELCOME10",
  "orderId": null,
  "items": [
    {
      "id": "ci1…",
      "foodId": "f2a9…",
      "name": "Chicken shawarma",
      "image": "https://…/shawarma.webp",
      "quantity": 2,
      "weight": null,
      "unitPrice": "115.00",
      "lineTotal": "230.00",
      "available": true,
      "variations": [
        {
          "variationId": "v1…",
          "optionIds": [ "o3…" ],
          "name": "Size",
          "options": [ { "optionId": "o3…", "name": "Large" } ]
        }
      ],
      "addons": [ { "addonId": "ad7…", "quantity": 1, "name": "Extra garlic" } ],
      "noteItemIds": [ "n4…" ],
      "noteItems": [ { "id": "n4…", "name": "Well done" } ],
      "note": "No onion",
      "round": null,
      "sentAt": null,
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
  "expiresAt": null,
  "updatedAt": "2026-12-14T10:03:40Z"
}
```

With a customer and an address, `customer` is `{ "id", "name", "phone" }` and `address` has the same fields as in section 3.5: `id`, `title`, `street`, `number`, `floor`, `apartment`, `landmark`, `lat`, `lng`, `zoneId`.

**Order object**

```json
{
  "id": "8c1e…",
  "orderNumber": "POS-8C1E40A1B2C3",
  "dailyOrderNumber": 41,
  "orderType": "takeaway",
  "orderSource": "pos",
  "status": "accepted",
  "paymentStatus": "paid",
  "sessionId": "s19…",
  "cashierManId": "cm2…",
  "groupModuleId": null,
  "customer": { "id": "u77…", "name": "Mona Adel", "phone": "01005550123" },
  "delivery": null,
  "dineIn": null,
  "items": [
    {
      "id": "oi1…",
      "foodId": "f2a9…",
      "name": "Chicken shawarma",
      "quantity": 2,
      "weight": null,
      "weightUnit": null,
      "unitPrice": "115.00",
      "lineTotal": "230.00",
      "variations": [ { "variationId": "v1…", "name": "Size", "optionId": "o3…", "option": "Large" } ],
      "addons": [ { "addonId": "ad7…", "name": "Extra garlic", "quantity": 1 } ],
      "note": "No onion, well done",
      "round": null,
      "sentAt": null,
      "voidedQuantity": 0,
      "refundedQuantity": 0
    }
  ],
  "couponCode": null,
  "subtotal": "230.00",
  "discountAmount": "23.00",
  "serviceCharge": "0.00",
  "deliveryFee": "0.00",
  "taxAmount": "28.98",
  "includedTaxAmount": "0.00",
  "totalAmount": "235.98",
  "paidAmount": "235.98",
  "refundedAmount": "0.00",
  "balance": "0.00",
  "payments": [
    {
      "id": "p1…",
      "financialAccountId": "fa1…",
      "accountName": "Cash - Front counter",
      "type": "cash",
      "amount": "235.98",
      "tendered": "250.00",
      "change": "14.02",
      "reference": null,
      "checkId": null
    }
  ],
  "note": null,
  "cancelReason": null,
  "createdAt": "2026-12-14T10:02:10Z"
}
```

`customer`, `delivery` and `dineIn` are `null` when they don't apply. In a delivery order:

```json
{
  "delivery": {
    "addressId": "ad1…",
    "address": {
      "id": "ad1…",
      "title": "Home",
      "street": "Abbas El Akkad",
      "number": "12",
      "floor": "3",
      "apartment": null,
      "landmark": null,
      "lat": 30.06,
      "lng": 31.34,
      "zoneId": "z4…",
      "building": "12",
      "location": null,
      "fulladdress": null,
      "phone": "01005550123",
      "addressZoneId": "z4…",
      "restaurantZoneId": "z1…",
      "addressZoneName": "Nasr City",
      "addressZoneNameAr": "مدينة نصر"
    },
    "driver": { "id": "dm3…", "name": "Hassan", "phone": "01115550199" },
    "shippingStatus": "assigned",
    "isCashCollected": false,
    "cashCollectedAt": null
  }
}
```

In a dine-in order (`checks` is empty until the bill is split):

```json
{
  "dineIn": {
    "table": { "id": "t5…", "number": "T5", "hallId": "h1…", "hallName": "Main hall" },
    "guests": 3,
    "captain": { "id": "cp1…", "name": "Karim" },
    "mergedIntoId": null,
    "mergedTables": [],
    "checks": [
      {
        "id": "ck1…",
        "number": 1,
        "label": "Check 1",
        "total": "128.80",
        "balance": "128.80",
        "status": "unpaid",
        "paidAt": null,
        "items": [ { "orderItemId": "oi1…", "quantity": 1 } ]
      }
    ]
  }
}
```

**Sales fields** (session summary and close, shift close, logout, day report)

```json
{
  "sales": {
    "count": 5,
    "gross": "333.34",
    "refunded": "25.08",
    "net": "308.26",
    "discounts": "0.00",
    "tax": "40.94",
    "includedTax": "0.00",
    "deliveryFees": "0.00",
    "platformDue": "30.10"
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
  "refunds": { "count": 2, "amount": "50.16" },
  "voids": { "count": 1, "amount": "100.00" },
  "cancelled": { "count": 1, "amount": "25.08" },
  "openTables": { "count": 1, "amount": "114.00" },
  "uncollectedDelivery": { "orders": 1, "amount": "260.00" }
}
```

### 3.1 Auth

Cashiers log in with one identifier: phone, userName or email. Login does not start the shift; POST /shifts/start does. Logout closes it.

#### POST `/auth/login`

**Log in.** identifier is the phone, the userName or the email; each belongs to one cashier only, across all restaurants. fcmToken is optional. This answer is directly in data, not in data.data. This does not start a shift. shift is null when the cashier has none open; otherwise it is the open shift, and the app continues it.

Request:

```json
{ "identifier": "ahmed4821", "password": "••••••", "fcmToken": "fcm…" }
```

Response:

```json
{
  "token": "eyJhbGci…",
  "user": {
    "id": "cm2…",
    "name": "Ahmed",
    "userName": "ahmed4821",
    "phone": "01005550147",
    "email": "ahmed@example.com",
    "image": null,
    "type": "cashier",
    "permissions": [ "pos.order.void" ]
  },
  "restaurant": { "restaurantId": "r1…", "name": "Keeto Grill" },
  "branch": { "branchId": "b1…", "name": "Nasr City", "nameAr": "مدينة نصر", "nameFr": null },
  "shift": null
}
```

Errors: 401 Invalid Credentials, 401 account or restaurant inactive.

#### GET `/auth/profile`

**Current user, shift and open sessions.** Used on app start to restore the screen. shift is null when none was started. When shift.timeEnded is true, show the close or continue dialog: it covers a cashier who was offline when the socket event was sent.

Response:

```json
{
  "user": {
    "id": "cm2…",
    "name": "Ahmed",
    "userName": "ahmed4821",
    "phone": "01005550147",
    "email": "ahmed@example.com",
    "image": null,
    "type": "cashier",
    "permissions": [ "pos.order.void" ]
  },
  "restaurant": { "restaurantId": "r1…", "name": "Keeto Grill" },
  "branch": { "branchId": "b1…", "name": "Nasr City", "nameAr": "مدينة نصر", "nameFr": null },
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

**Log out and close the shift.** Closes the shift if one is open, with the same rules and totals as /shifts/close, and removes the FCM token. The app must delete its token. If no shift was started, shift is null. The closed shift comes with its sales, in the same fields as the day report, and a slip to print.

Response:

```json
{
  "shift": {
    "cashierShiftId": "cs8…",
    "shiftId": "sh1…",
    "name": "Morning",
    "status": "closed",
    "startedAt": "2026-12-14T06:00:00Z",
    "expectedEndAt": "2026-12-14T14:00:00Z",
    "endedAt": "2026-12-14T14:10:00Z",
    "timeEnded": true,
    "continued": true,
    "overtimeMinutes": 10,
    "branchId": "b1…",
    "sessionsCount": 2,
    "cashDifference": "15.00",
    "cashDifferenceType": "shortage",
    "printJobs": [
      {
        "printerId": null,
        "type": "shift_report",
        "copies": 1,
        "lines": [ { "text": "Keeto Grill", "bold": true, "size": 2 }, { "text": "Nasr City" } ]
      }
    ]
  }
}
```

Plus all the **Sales fields** (section 3.0), inside `shift`.

Errors: `409 SESSION_STILL_OPEN`.

### 3.2 Bootstrap

Branch setup and menu. The menu is cached on the server, and bootstrap is read fresh on every call.

#### GET `/bootstrap`

**Load branch setup.** Order types, platforms, shifts, and cash points with their accounts. Load it again on the socket event bootstrap.updated and when the socket reconnects. No event is sent when canStart changes only because time passed, so load it again when the start shift screen opens. Only active platforms and accounts are returned. canStart is true for every shift the cashier can start now; two close shifts can both be true. canStartFrom is the earliest time it can start. isDefault marks the one the server picks when shiftId is not sent, at most one. financialAccounts[].imageUrl is the picture the admin set for the account, or null. isClosed is true when the admin already closed the whole shift for today; it can not be started again until its next day. Currency, tax, service charge, printers and cancel reasons are not in it: totals come from the server, and note items come with each product in the menu.

Response:

```json
{
  "branch": {
    "id": "b1…",
    "name": "Nasr City",
    "nameAr": "مدينة نصر",
    "nameFr": null,
    "timezone": "Africa/Cairo"
  },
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
      "nameAr": "كاشير المدخل",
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
      "imageUrl": null,
      "type": "cash",
      "requiresReference": false
    },
    {
      "id": "fa2…",
      "name": "CIB card machine",
      "imageUrl": "https://…/financialAccounts/cib.webp",
      "type": "card",
      "requiresReference": true
    },
    {
      "id": "fa3…",
      "name": "Vodafone Cash",
      "imageUrl": "https://…/financialAccounts/vodafone.webp",
      "type": "wallet",
      "requiresReference": true
    }
  ],
  "captains": [ { "id": "cp1…", "name": "Karim", "hallIds": [ "h1…" ] } ],
  "shifts": [
    {
      "id": "sh1…",
      "name": "Morning",
      "nameAr": "صباحي",
      "nameFr": null,
      "startTime": "08:00",
      "endTime": "16:00",
      "maxStartTime": 30,
      "canStartFrom": "07:30",
      "canStart": true,
      "isClosed": false,
      "isDefault": true
    }
  ]
}
```

#### GET `/menu`

**Load POS menu.** Products marked pos or all, with POS prices, variations, add-ons, offers and availability. Pass groupModuleId to get the platform prices. finalPrice is price after the running offer or product discount. offer is null when no offer runs now. image is the full link of the picture. version is a fingerprint of this answer: it changes only when something in the menu changes (price, name, image, availability). Save it with the menu for the same orderType, groupModuleId and lang; if a reload returns the same version, there is no need to redraw or save the menu again. For products sold by weight, send weight in weightUnit. The server keeps the menu in Redis and builds it again after any change from the admin panel or the SuperAdmin, and when an offer starts or ends. The cart always takes its prices from the database. The socket event menu.updated tells the app when to load it again; also load it at login and whenever the socket reconnects, because a notice sent while the app was offline is not repeated.

| **Query** | **Type** | **Notes** |
|---|---|---|
| `orderType` | enum | takeaway (default) \| delivery \| dine_in. Prices can differ by type |
| `groupModuleId` | uuid | Optional. Prices for this platform |
| `lang` | ar\|en\|fr | Optional, else Accept-Language |

Response:

```json
{
  "version": "9f2c41d07be3a815",
  "categories": [
    {
      "id": "cat3…",
      "name": "Grill",
      "image": "https://…/categories/grill.webp",
      "sort": 1
    }
  ],
  "foods": [
    {
      "id": "f2a9…",
      "categoryId": "cat3…",
      "subcategoryId": "sub1…",
      "name": "Chicken shawarma",
      "image": "https://…/foods/shawarma.webp",
      "price": "95.00",
      "finalPrice": "80.00",
      "soldBy": "unit",
      "weightUnit": null,
      "allowCustomWeight": false,
      "maxQuantity": null,
      "available": true,
      "variations": [
        {
          "id": "v1…",
          "name": "Size",
          "required": true,
          "multi": false,
          "min": null,
          "max": null,
          "options": [
            {
              "id": "o3…",
              "name": "Large",
              "price": "20.00",
              "priceMode": "fixed",
              "weightValue": null,
              "isDefault": false,
              "addons": [ { "id": "ad8…", "name": "Dip", "price": "6.00", "required": false } ]
            }
          ]
        }
      ],
      "addons": [ { "id": "ad7…", "name": "Extra garlic", "price": "10.00" } ],
      "noteGroupIds": [ "ng1…" ],
      "noteItems": [ { "id": "n4…", "name": "Well done" } ],
      "offer": { "price": "80.00", "startTime": "12:00:00", "endTime": "18:00:00" }
    }
  ]
}
```

### 3.3 Shift

Many cashiers can work the same shift. Each one starts it for themselves, has their own sessions and cash, and closes it at logout without affecting the others.

#### POST `/shifts/start`

**Start the shift and open the first session.** shiftId is optional. Without it, the server picks the active shift of the branch whose time is now, from maxStartTime minutes before startTime until endTime. With it, the same time rule is checked on that shift: the evening shift is refused while only the morning one can start, and accepted from its canStartFrom. The answer to a refusal lists the shifts with canStartFrom and canStart. If two fit and shiftId is not sent, the one that starts later wins: with maxStartTime 30, a cashier who begins at 15:45 gets the 16:00 shift, not the one ending at 16:00. Starting early does not change the end time. It also opens the drawer session in the same call. cashPointId can be left out when the branch has only one active POS. openingCash is the counted cash; left out, it is the cash the POS holds now. If the session can not open, the shift does not start.

Request:

```json
{ "shiftId": "sh1…", "cashPointId": "c1…", "openingCash": "500.00" }
```

Response:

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
    "openingDifferenceType": "balanced",
    "openedAt": "2026-12-14T06:00:00Z"
  }
}
```

Errors: `403 SHIFT_NOT_AVAILABLE` (lists the shifts of the branch with their times), `409 SHIFT_ALREADY_STARTED` (returns the open shift), `400 CASH_POINT_REQUIRED` (lists them), `409 CASH_POINT_IN_USE`, `409 CASH_POINT_INACTIVE`, `409 ACCOUNT_SHARED`.

#### POST `/shifts/continue`

**Continue the same shift (overtime).** The answer "Continue" in the shift.ended dialog. The same shift and its sessions stay open, and the extra time is counted in overtimeMinutes. There is no reminder after it. No body.

Response:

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

**Close the shift, stay logged in.** The answer "Close shift" in the dialog. Close every open session first. After it, the cashier can start another shift without logging in again. No body. The answer has the sales of the shift and a slip to print.

Response:

```json
{
  "cashierShiftId": "cs8…",
  "shiftId": "sh1…",
  "name": "Morning",
  "status": "closed",
  "startedAt": "2026-12-14T06:00:00Z",
  "expectedEndAt": "2026-12-14T14:00:00Z",
  "endedAt": "2026-12-14T14:10:00Z",
  "timeEnded": true,
  "continued": true,
  "overtimeMinutes": 10,
  "branchId": "b1…",
  "sessionsCount": 2,
  "cashDifference": "15.00",
  "cashDifferenceType": "shortage",
  "printJobs": [
    {
      "printerId": null,
      "type": "shift_report",
      "copies": 1,
      "lines": [ { "text": "Keeto Grill", "bold": true, "size": 2 }, { "text": "Nasr City" } ]
    }
  ]
}
```

Plus all the **Sales fields** (section 3.0).

Errors: `409 SHIFT_NOT_STARTED`, `409 SESSION_STILL_OPEN` (lists them).

### 3.4 Sessions

A session is one cashier on one cash point (one drawer) with its own cash count. A cashier can have several open at once, each on a different cash point. Two cashiers never share an open drawer, so cash never mixes. Closing a session does not close the shift; logout does.

#### GET `/sessions/current`

**Get my open sessions.** Returns a list. It is empty when no session is open.

Response:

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

**Open another session.** Not needed for the first one: /shifts/start opens it. Use it for a second POS, or after closing a session in the same shift. Belongs to the shift the cashier started. Can be called again while another session is open, with a different cash point. If the counted opening cash differs from the POS account, the gap is returned in openingDifference, with openingDifferenceType over, shortage or balanced, and saved in the ledger.

Request:

```json
{ "cashPointId": "c1…", "openingCash": "500.00" }
```

Response:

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
  "openingDifferenceType": "balanced",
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

Response:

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

**X report (mid-shift).** Live cash totals. Does not close anything. other is what the admin moved on this drawer during the session (expenses, transfers, adjustments). Also returns the sales by order type, platform and financial account, and a slip to print. After the session closes, the same call returns its Z report.

Response:

```json
{
  "id": "s19…",
  "number": "S-0142",
  "status": "open",
  "cashPointId": "c1…",
  "cashPointName": "Front counter",
  "cashierShiftId": "cs8…",
  "openingCash": "500.00",
  "openedAt": "2026-12-14T06:01:00Z",
  "cash": {
    "cashAccountId": "fa1…",
    "opening": "500.00",
    "openingDifference": "0.00",
    "openingDifferenceType": "balanced",
    "cashSales": "8880.00",
    "deliveryCashCollected": "220.00",
    "cashIn": "0.00",
    "cashOut": "150.00",
    "refunds": "0.00",
    "other": "0.00",
    "expected": "9450.00"
  },
  "openOrders": [ { "id": "9d2…", "dailyOrderNumber": 19, "tableNumber": "T5", "totalAmount": "640.00" } ],
  "countedCash": null,
  "difference": null,
  "differenceType": null,
  "closedAt": null,
  "printJobs": [
    {
      "printerId": null,
      "type": "session_report",
      "copies": 1,
      "lines": [ { "text": "Keeto Grill", "bold": true, "size": 2 }, { "text": "Nasr City" } ]
    }
  ]
}
```

Plus all the **Sales fields** (section 3.0).

#### POST `/sessions/:id/close`

**Close with a cash count.** The answer is the Z report of the session: the same sales fields as the summary, and a slip to print. Compares the counted cash with the POS cash account and saves the difference in the ledger. difference is never negative: differenceType says over, shortage (عجز) or balanced. The cash stays in the drawer for the next session. The shift stays open. Cash still with drivers does not block closing: uncollectedDelivery shows it, and any later session of the branch can collect it. Open tables of this session do block it: send leaveOpenOrders: true to hand them over, and any other session takes their payment.

Request:

```json
{ "countedCash": "9435.00", "leaveOpenOrders": false, "note": "15 short, checked twice" }
```

Response:

```json
{
  "id": "s19…",
  "number": "S-0142",
  "status": "closed",
  "cashPointId": "c1…",
  "cashPointName": "Front counter",
  "cashierShiftId": "cs8…",
  "openingCash": "500.00",
  "openedAt": "2026-12-14T06:01:00Z",
  "cash": {
    "cashAccountId": "fa1…",
    "opening": "500.00",
    "openingDifference": "0.00",
    "openingDifferenceType": "balanced",
    "cashSales": "8880.00",
    "deliveryCashCollected": "220.00",
    "cashIn": "0.00",
    "cashOut": "150.00",
    "refunds": "0.00",
    "other": "0.00",
    "expected": "9450.00"
  },
  "openOrders": [],
  "countedCash": "9435.00",
  "difference": "15.00",
  "differenceType": "shortage",
  "closedAt": "2026-12-14T14:05:00Z",
  "printJobs": [
    {
      "printerId": null,
      "type": "session_report",
      "copies": 1,
      "lines": [ { "text": "Keeto Grill", "bold": true, "size": 2 }, { "text": "Nasr City" } ]
    }
  ],
  "expectedCash": "9450.00",
  "note": "15 short, checked twice"
}
```

Plus all the **Sales fields** (section 3.0).

Errors: `409 SESSION_NOT_OPEN`, `409 OPEN_ORDERS_EXIST`.

### 3.5 Customers

Phone-first lookup for delivery, and optional for takeaway and dine-in. Create and update take the addresses in the same call.

#### GET `/customers`

**Search by phone or name.** Only customers of this restaurant. A phone finds every way it was saved (+20, 0020, 0).

| **Query** | **Type** | **Notes** |
|---|---|---|
| `phone` | string | At least 4 digits, prefix match |
| `search` | string | Name |
| `page, limit` | int | Default 1, 20 |

Response:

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

**Create a customer with addresses.** addresses is optional and can hold several. type is home (default), work or other. title and street are required. Each address needs lat and lng, or a zoneId from GET /delivery/zones when the cashier has no location. With both, the location decides the zone. The phone is saved as 01…. 409 returns customerId in details so the app can select the existing customer.

Request:

```json
{
  "name": "Mona Adel",
  "phone": "0100 555 0123",
  "addresses": [
    {
      "type": "home",
      "title": "Home",
      "street": "Abbas El Akkad",
      "number": "12",
      "floor": "3",
      "apartment": null,
      "landmark": null,
      "lat": 30.06,
      "lng": 31.34
    }
  ]
}
```

Response:

```json
{
  "id": "u77…",
  "name": "Mona Adel",
  "phone": "01005550123",
  "hasAccount": false,
  "addresses": [
    {
      "id": "ad1…",
      "title": "Home",
      "street": "Abbas El Akkad",
      "number": "12",
      "floor": "3",
      "apartment": null,
      "landmark": null,
      "lat": 30.06,
      "lng": 31.34,
      "zoneId": "z4…"
    }
  ]
}
```

Errors: `409 PHONE_EXISTS`, `422 OUT_OF_ZONE`.

#### GET `/customers/:id`

**One customer with addresses.** hasAccount is true for a customer who registered online. Of their addresses, only those added from this POS or already used in an order here are shown.

Response:

```json
{
  "id": "u77…",
  "name": "Mona Adel",
  "phone": "01005550123",
  "hasAccount": false,
  "addresses": [
    {
      "id": "ad1…",
      "title": "Home",
      "street": "Abbas El Akkad",
      "number": "12",
      "floor": "3",
      "apartment": null,
      "landmark": null,
      "lat": 30.06,
      "lng": 31.34,
      "zoneId": "z4…"
    }
  ]
}
```

Errors: 404 customer not found.

#### PUT `/customers/:id`

**Update a customer.** Send only what changes. For a customer with an online account you can add addresses, but the name, phone and addresses they saved themselves are theirs to change. An address with an id is updated; one without an id is added. Addresses you leave out stay as they are.

Request:

```json
{
  "name": "Mona Adel",
  "phone": "0100 555 0124",
  "addresses": [
    { "id": "ad1…", "floor": "4" },
    {
      "type": "work",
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

Response:

```json
{
  "id": "u77…",
  "name": "Mona Adel",
  "phone": "01005550124",
  "hasAccount": false,
  "addresses": [
    {
      "id": "ad1…",
      "title": "Home",
      "street": "Abbas El Akkad",
      "number": "12",
      "floor": "4",
      "apartment": null,
      "landmark": null,
      "lat": 30.06,
      "lng": 31.34,
      "zoneId": "z4…"
    },
    {
      "id": "ad2…",
      "title": "Work",
      "street": "Makram Ebeid",
      "number": "40",
      "floor": null,
      "apartment": null,
      "landmark": null,
      "lat": 30.07,
      "lng": 31.35,
      "zoneId": "z4…"
    }
  ]
}
```

Errors: 404 customer not found, `409 PHONE_EXISTS`, `409 CUSTOMER_HAS_ACCOUNT`, `422 OUT_OF_ZONE`.

#### GET `/customers/:id/addresses`

**List saved addresses.**

Response:

```json
[
  {
    "id": "ad1…",
    "title": "Home",
    "street": "Abbas El Akkad",
    "number": "12",
    "floor": "3",
    "apartment": null,
    "landmark": null,
    "lat": 30.06,
    "lng": 31.34,
    "zoneId": "z4…"
  }
]
```

#### GET `/delivery/zones`

**Zones of the branch.** To choose the zone by name when there is no location.

Response:

```json
[ { "zoneId": "z4…", "name": "Nasr City", "deliveryFee": "25.00" } ]
```

#### POST `/delivery/quote`

**Check zone and delivery fee.** Zones of this branch first, then those of the whole restaurant. When several cover the address, the highest fee is used, as online. A free delivery offer or coupon is applied in the cart, not here.

Request:

```json
{ "addressId": "ad2…" }
```

Response:

```json
{ "deliverable": true, "zoneId": "z4…", "deliveryFee": "25.00", "estimatedMinutes": 40 }
```

Errors: `422 OUT_OF_ZONE`.

### 3.6 Carts

Takeaway and delivery carts are saved on the server. A normal order is two calls: create the cart with its items, then check out. One PUT covers every change, and each answer returns the full cart with new totals.

#### POST `/carts`

**Create a cart with its items.** Send everything you already know. Only orderType is required. groupModuleId (takeaway only) applies the platform prices. orderType is takeaway or delivery. customerId is optional for takeaway. addressId is for delivery only, and can be added later, before checkout. weight is only for food sold by weight. customer is { id, name, phone } and address has the same fields as in Customers, or null. available turns false on a line that can not be sold now. label is null until the cart is held, expiresAt too. orderId is filled after checkout.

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
      "weight": null,
      "variations": [ { "variationId": "v1…", "optionIds": [ "o3…" ] } ],
      "addons": [ { "addonId": "ad7…", "quantity": 1 } ],
      "noteItemIds": [ "n4…" ],
      "note": "No onion"
    }
  ]
}
```

Response is the **Cart object** (section 3.0).

Errors: `422 PLATFORM_TAKEAWAY_ONLY`, `409 SESSION_NOT_OPEN`, `409 MODULE_INACTIVE`, `422 FOOD_UNAVAILABLE`, `422 COUPON_INVALID`, `422 CUSTOMER_REQUIRED`, `409 CUSTOMER_BLOCKED`, `422 OUT_OF_ZONE`.

#### PUT `/carts/:id`

**Change anything in the cart.** Add, change or remove items, or set the customer, address, coupon, order type or platform. Only version is required; fields you leave out stay the same. items, when sent, is the full list: a line with an id is kept or changed, a line without an id is new, and a missing line is removed. Changing the customer or the order type removes the old address. Changing a held cart makes it active again. An item that is in the kitchen (sentAt is filled) can only be removed or reduced: that needs voidReason and the permission pos.order.void, and the answer has printJobs with a VOID ticket. The platform can not change after items were sent.

Request:

```json
{
  "version": 1,
  "orderType": "takeaway",
  "groupModuleId": null,
  "customerId": "u77…",
  "addressId": null,
  "couponCode": "WELCOME10",
  "voidReason": null,
  "items": [ { "id": "ci1…", "quantity": 3 }, { "foodId": "f9b2…", "quantity": 1 } ]
}
```

Response is the **Cart object** (section 3.0), with:

```json
{ "version": 2 }
```

Errors: `409 CART_CHANGED` (returns the latest cart), `409 CART_CONVERTED`, `409 ITEM_ALREADY_SENT`, `400 VOID_REASON_REQUIRED`, `403 PERMISSION_DENIED`, `409 CART_NOT_ACTIVE`, `422 FOOD_UNAVAILABLE`, `422 COUPON_INVALID`, `422 OUT_OF_ZONE`.

#### GET `/carts/held`

**List held carts.** customer can be null. All held carts of the branch, newest first, and every unpaid cart that is in the kitchen, even if it was not held (status active). orderStatus is null, preparing or ready. A cart in the kitchen does not expire. Every terminal sees the same list.

| **Query** | **Type** | **Notes** |
|---|---|---|
| `search` | string | Label, customer name or phone |
| `page, limit` | int | Default 1, 20 |

Response:

```json
{
  "data": [
    {
      "id": "ct1…",
      "label": "H-07",
      "holdLabel": "Blue shirt",
      "status": "held",
      "orderStatus": "preparing",
      "dailyOrderNumber": 41,
      "orderType": "takeaway",
      "groupModuleId": null,
      "itemsCount": 3,
      "totalAmount": "235.98",
      "heldAt": "2026-12-14T10:05:00Z",
      "heldBy": "Ahmed",
      "customer": { "id": "u77…", "name": "Mona Adel", "phone": "01005550123" }
    }
  ],
  "pagination": { "page": 1, "limit": 20, "totalItems": 1, "totalPages": 1 }
}
```

#### GET `/carts/:id`

**Open a cart.** Used to open a held cart from GET /carts/held and see the items inside it, with the names of the choices, add-ons and notes. An item that is no longer sold keeps its name, but the names of its choices are null. Prices are checked again, and warnings say what changed: PRICE_CHANGED, FOOD_UNAVAILABLE or COUPON_INVALID. Opening it changes nothing, so it stays in the held list until someone edits it or checks out.

Response is the **Cart object** (section 3.0), with:

```json
{
  "label": "H-07",
  "holdLabel": "Blue shirt",
  "status": "held",
  "expiresAt": "2026-12-14T22:00:00Z",
  "warnings": [
    {
      "itemId": "ci1…",
      "reason": "PRICE_CHANGED",
      "oldUnitPrice": "110.00",
      "newUnitPrice": "115.00"
    },
    {
      "itemId": "ci2…",
      "reason": "FOOD_UNAVAILABLE",
      "message": "\"Cola\" is not available now"
    }
  ]
}
```

#### POST `/carts/:id/hold`

**Hold the cart.** The customer steps aside. holdLabel describes them. The cart gets the smallest free number in the branch, such as H-01, and expires after 12 hours, unless it is in the kitchen.

Request:

```json
{ "holdLabel": "Blue shirt" }
```

Response:

```json
{
  "id": "ct1…",
  "label": "H-07",
  "holdLabel": "Blue shirt",
  "status": "held",
  "orderStatus": null,
  "version": 2,
  "heldAt": "2026-12-14T10:05:00Z",
  "expiresAt": "2026-12-14T22:05:00Z"
}
```

Errors: `409 CART_EMPTY`.

#### POST `/carts/:id/print-check`

**Print the check before payment.** Optional. For takeaway or delivery customers who want to see the bill first. Changes nothing in the cart.

Response:

```json
{
  "printJobs": [
    {
      "printerId": null,
      "type": "check",
      "copies": 1,
      "lines": [ { "text": "Keeto Grill", "bold": true, "size": 2 }, { "text": "Nasr City" } ]
    }
  ]
}
```

Errors: `409 CART_EMPTY`.

#### GET `/carts/:id/receipt`

**Check before payment (PDF).** The paper of print-check as a PDF for an 80 mm printer, in the design of the admin receipt. The answer is the PDF file, not JSON.

| **Query** | **Type** | **Notes** |
|---|---|---|
| `lang` | enum | ar (default) \| en |

Errors: `409 CART_EMPTY`, `409 CART_NOT_ACTIVE`, `409 CART_CONVERTED`.

#### GET `/carts/:id/kitchen-receipt`

**Kitchen ticket of a cart (PDF).** The same design without any prices. The answer is the PDF file. Use the pdfUrl of the print job: it already has round, or void and reason.

| **Query** | **Type** | **Notes** |
|---|---|---|
| `lang` | enum | ar (default) \| en |
| `round` | int | Optional. One round |
| `void` | text | Voided items, id:quantity with commas |
| `reason` | text | Printed on a void ticket |

Errors: 404 nothing to print.

#### POST `/carts/:id/checkout`

**Turn the cart into an order.** Header Idempotency-Key required. For a delivery order, order.delivery is filled (see the Order object). Works on active and held carts. Creates the order, sends it to the kitchen and returns the kitchen ticket and receipt. If the cart was already in the kitchen, only the items not sent before get a ticket, sent items keep the price they had when they were sent, and the order keeps the cart orderStatus and daily number. Takeaway sends payments here. Delivery needs a customer and an address, and sends either no payments (cash on delivery) or the full amount. Payments are left out for a platform with due on. Payments must add up to the total; extra cash goes in tendered and comes back as change. Sending the same request again with the same key returns the same order and charges nothing.

Request:

```json
{
  "expectedTotal": "235.98",
  "payments": [
    {
      "financialAccountId": "fa1…",
      "amount": "235.98",
      "tendered": "250.00",
      "reference": null
    }
  ]
}
```

Response:

```json
{
  "cartId": "ct1…",
  "order": "… Order object …",
  "change": "14.02",
  "printJobs": [
    {
      "printerId": null,
      "type": "kitchen",
      "copies": 1,
      "round": 1,
      "lines": [ { "text": "Keeto Grill", "bold": true, "size": 2 }, { "text": "Nasr City" } ]
    },
    {
      "printerId": null,
      "type": "receipt",
      "copies": 1,
      "lines": [ { "text": "Keeto Grill", "bold": true, "size": 2 }, { "text": "Nasr City" } ]
    }
  ]
}
```

Errors: `409 SESSION_NOT_OPEN`, `422 SESSION_REQUIRED`, `409 PRICE_CHANGED` (expectedTotal differs), `409 CART_EMPTY`, `409 CART_CONVERTED`, `422 PAYMENT_REQUIRED`, `422 PAYMENT_EXCEEDS_BALANCE`, `422 REFERENCE_REQUIRED`, `422 ACCOUNT_NOT_IN_POS`, `400 PLATFORM_PAYS_LATER`, `400 IDEMPOTENCY_KEY_REQUIRED`, `422 CUSTOMER_REQUIRED`, `422 ADDRESS_REQUIRED`, `409 CUSTOMER_BLOCKED`, `422 OUT_OF_ZONE`, `409 IDEMPOTENCY_CONFLICT`.

#### DELETE `/carts/:id`

**Abandon a cart.** The customer left. The cart is marked abandoned and kept for the record. If items are in the kitchen, reason and the permission pos.order.cancel are required, and printJobs has a VOID ticket; otherwise printJobs is empty.

Request:

```json
{ "reason": "Customer left" }
```

Response:

```json
{ "id": "ct1…", "status": "abandoned", "printJobs": [] }
```

Errors: `409 CART_CONVERTED`, `409 CART_NOT_ACTIVE`, `400 VOID_REASON_REQUIRED`, `403 PERMISSION_DENIED`.

### 3.7 Orders

One order model for all three types. Takeaway and delivery orders come from cart checkout; dine-in orders are opened here.

#### POST `/orders`

**Open a dine-in order.** Header Idempotency-Key required. Dine-in only: the open order is the table's cart. Takeaway and delivery orders are created by POST /carts/:id/checkout. guests can not be more than the capacity of the table. Items are optional here and stay unsent until send-to-kitchen. Each item keeps the price it had when it was added, so a later menu change does not touch an open bill. captainId must work in that hall. Coupons are for carts only.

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
      "weight": null,
      "variations": [ { "variationId": "v1…", "optionIds": [ "o3…" ] } ],
      "addons": [ { "addonId": "ad7…", "quantity": 1 } ],
      "noteItemIds": [ "n4…" ],
      "note": "No onion"
    }
  ],
  "note": ""
}
```

Response is the **Order object** (section 3.0), with:

```json
{
  "id": "9d2…",
  "orderNumber": "POS-9D2B51C0D1E2",
  "orderType": "dine_in",
  "status": "open",
  "paymentStatus": "unpaid",
  "dineIn": {
    "table": { "id": "t5…", "number": "T5", "hallId": "h1…", "hallName": "Main hall" },
    "guests": 3,
    "captain": { "id": "cp1…", "name": "Karim" },
    "mergedIntoId": null,
    "mergedTables": [],
    "checks": []
  },
  "paidAmount": "0.00",
  "balance": "235.98",
  "payments": []
}
```

Errors: `409 SESSION_NOT_OPEN`, `422 SESSION_REQUIRED`, `409 TABLE_OCCUPIED`, `409 TABLE_INACTIVE`, `422 TABLE_CAPACITY_EXCEEDED`, `409 MODULE_INACTIVE`, `409 IDEMPOTENCY_CONFLICT`.

#### GET `/orders`

**List orders.** Includes the online orders of the branch when source=all. They can be viewed only; accepting them from the POS is not built yet.

| **Query** | **Type** | **Notes** |
|---|---|---|
| `status` | csv | e.g. accepted,preparing |
| `orderType` | enum | takeaway\|delivery\|dine_in |
| `source` | enum | pos\|online\|all, default all |
| `sessionId` | uuid | Orders of one session |
| `tableId` | uuid |  |
| `groupModuleId` | uuid | Orders of one platform |
| `deliveryManId` | uuid | Orders of one driver |
| `paymentStatus` | enum | unpaid \| partial \| paid \| due \| partially_refunded \| refunded |
| `search` | string | Order number or phone |
| `from, to` | date |  |
| `page, limit` | int | Default 1, 20 |

Response:

```json
{
  "data": [
    {
      "id": "8c1e…",
      "orderNumber": "POS-8C1E40A1B2C3",
      "dailyOrderNumber": 41,
      "orderType": "takeaway",
      "orderSource": "pos",
      "status": "ready",
      "paymentStatus": "paid",
      "groupModuleId": null,
      "deliveryManId": null,
      "tableId": null,
      "tableNumber": null,
      "guests": null,
      "totalAmount": "235.98",
      "customerName": "Mona Adel",
      "createdAt": "2026-12-14T10:02:10Z"
    }
  ],
  "pagination": { "page": 1, "limit": 20, "totalItems": 84, "totalPages": 5 }
}
```

#### GET `/orders/:id`

**Order details.** customer, delivery and dineIn are null when they do not apply. delivery is filled for delivery orders and dineIn for tables: see the Order object.

Response is the **Order object** (section 3.0).

#### POST `/orders/:id/items`

**Add items (new round).** Allowed while the order is open or billing (billing goes back to open). New items stay unsent until send-to-kitchen. Checks that are not paid yet are removed, so split the bill again.

Request:

```json
{
  "items": [
    {
      "foodId": "f2a9…",
      "quantity": 2,
      "weight": null,
      "variations": [ { "variationId": "v1…", "optionIds": [ "o3…" ] } ],
      "addons": [ { "addonId": "ad7…", "quantity": 1 } ],
      "noteItemIds": [ "n4…" ],
      "note": "No onion"
    }
  ]
}
```

Response:

```json
{
  "addedItemIds": [ "oi9…" ],
  "subtotal": "230.00",
  "discountAmount": "23.00",
  "taxAmount": "28.98",
  "includedTaxAmount": "0.00",
  "totalAmount": "235.98",
  "order": "… Order object …"
}
```

#### PATCH `/orders/:id/items/:itemId`

**Change or remove an unsent item.** Send quantity, note or both. quantity 0 removes the item. note replaces the whole note. The answer is the full order.

Request:

```json
{ "quantity": 1, "note": "Well done" }
```

Response is the **Order object** (section 3.0), with:

```json
{
  "id": "9d2…",
  "orderNumber": "POS-9D2B51C0D1E2",
  "orderType": "dine_in",
  "status": "open",
  "paymentStatus": "unpaid",
  "dineIn": {
    "table": { "id": "t5…", "number": "T5", "hallId": "h1…", "hallName": "Main hall" },
    "guests": 3,
    "captain": { "id": "cp1…", "name": "Karim" },
    "mergedIntoId": null,
    "mergedTables": [],
    "checks": []
  },
  "paidAmount": "0.00",
  "balance": "235.98",
  "payments": []
}
```

Errors: `409 ITEM_ALREADY_SENT` (use void).

#### POST `/orders/:id/items/:itemId/void`

**Void a sent item.** Returns a void ticket for the kitchen and logs who did it and why. Without quantity, everything left of the item is voided. Items on a check that was already paid can not be voided: refund them after the order is closed. When the guests already paid the rest, the void closes the table.

Permission: `pos.order.void`

Request:

```json
{ "quantity": 1, "reason": "Wrong item" }
```

Response:

```json
{
  "id": "oi9…",
  "voidedQuantity": 1,
  "quantity": 1,
  "status": "open",
  "subtotal": "230.00",
  "discountAmount": "23.00",
  "taxAmount": "28.98",
  "includedTaxAmount": "0.00",
  "totalAmount": "235.98",
  "balance": "128.80",
  "printJobs": [
    {
      "printerId": null,
      "type": "void",
      "copies": 1,
      "lines": [ { "text": "Keeto Grill", "bold": true, "size": 2 }, { "text": "Nasr City" } ]
    }
  ]
}
```

Errors: `409 ITEM_NOT_SENT` (change it instead), `409 VOID_QUANTITY`, `409 ALREADY_PAID`.

#### POST `/orders/:id/send-to-kitchen`

**Send to the kitchen: cart or order.** id is an order, or a cart that is not paid yet (active or held, takeaway or delivery). Sends only the items not sent before, as a new round. For a cart, the answer has cartId, the new version, orderStatus preparing and the dailyOrderNumber that the order will keep; the cart then stays in GET /carts/held until it is paid or cancelled. For a dine-in order it works as before. A takeaway or delivery order was already sent by checkout, so this moves it from accepted to preparing and returns the ticket marked COPY. Stamps sentAt and round on unsent items and returns their kitchen ticket. If the answer was lost, print the round again with GET /orders/:id/print?type=kitchen&round=2. Routing to several kitchen printers by category is not built.

Response:

```json
{
  "cartId": null,
  "orderId": "9d2…",
  "orderStatus": "open",
  "round": 2,
  "items": [
    {
      "id": "oi9…",
      "foodId": "f2a9…",
      "name": "Mixed grill",
      "quantity": 2,
      "weight": null,
      "weightUnit": null,
      "unitPrice": "115.00",
      "lineTotal": "230.00",
      "variations": [ { "variationId": "v1…", "name": "Size", "optionId": "o3…", "option": "Large" } ],
      "addons": [ { "addonId": "ad7…", "name": "Extra garlic", "quantity": 1 } ],
      "note": "No onion, well done",
      "round": 2,
      "sentAt": "2026-12-14T13:20:00Z",
      "voidedQuantity": 0,
      "refundedQuantity": 0
    }
  ],
  "printJobs": [
    {
      "printerId": null,
      "type": "kitchen",
      "copies": 1,
      "round": 2,
      "lines": [ { "text": "Keeto Grill", "bold": true, "size": 2 }, { "text": "Nasr City" } ]
    }
  ]
}
```

Errors: `409 NOTHING_TO_SEND`, `409 CART_EMPTY`, `409 CART_CONVERTED` (returns orderId), `409 CART_NOT_ACTIVE`, `409 CART_CHANGED`, `422 FOOD_UNAVAILABLE`, `409 SESSION_NOT_OPEN` (cart), `409 INVALID_TRANSITION`, `409 ONLINE_ORDER`.

#### PATCH `/orders/:id/status`

**Move order status.** id can also be an unpaid cart that is in the kitchen: only ready is accepted for it. Only transitions in the status table are accepted. One step at a time. Takeaway: preparing, ready, completed. Delivery: preparing, ready, out_for_delivery (needs a driver), delivered. A paid delivery becomes completed when it is delivered; cash on delivery is completed by collect-cash. A dine-in order has no steps here: printing the check and paying move it. An online order is refused.

Request:

```json
{ "status": "ready" }
```

Response:

```json
{ "id": "8c1e…", "status": "ready" }
```

Errors: `409 INVALID_TRANSITION`, `409 NOT_PAID` (completed on unpaid order), `409 DRIVER_REQUIRED`, `409 ONLINE_ORDER`.

#### POST `/orders/:id/discount`

**Manual discount.** Before any payment. Replaces a previous manual discount. Max percent from settings.

Permission: `pos.discount.manual`

Request:

```json
{ "type": "percentage", "value": "10.00", "reason": "Regular customer" }
```

Response:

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

**Cancel an order.** Takeaway: while accepted or preparing. Delivery: until it is delivered, for example when the customer refuses it; the driver is freed. Dine-in: while open or billing; the table is freed. A dine-in order with nothing sent to the kitchen and nothing paid can be cancelled without the permission. Send reasonId or reason. Cancelling does not move money: refundDue says how much to give back with a refund. A platform no longer owes a cancelled order.

Permission: `pos.order.cancel`

Request:

```json
{ "reasonId": "rs1…", "reason": "Customer left" }
```

Response:

```json
{
  "id": "8c1e…",
  "status": "cancelled",
  "refundDue": "0.00",
  "printJobs": [
    {
      "printerId": null,
      "type": "void",
      "copies": 1,
      "lines": [ { "text": "Keeto Grill", "bold": true, "size": 2 }, { "text": "Nasr City" } ]
    }
  ]
}
```

#### POST `/orders/:id/refund`

**Refund a completed or cancelled order.** Header Idempotency-Key required. Leave items out to refund everything that is left. An item is refunded at what the customer really paid for it, after discount and tax. The refund comes out of the chosen financial account; a cash refund also comes out of the drawer of the chosen session.

Permission: `pos.order.refund`

Request:

```json
{
  "items": [ { "orderItemId": "oi1…", "quantity": 1 } ],
  "financialAccountId": "fa1…",
  "reason": "Cold food"
}
```

Response:

```json
{
  "refundId": "rf1…",
  "amount": "115.00",
  "status": "completed",
  "paymentStatus": "partially_refunded"
}
```

Errors: `409 SESSION_NOT_OPEN`, `422 SESSION_REQUIRED`, `409 ALREADY_REFUNDED`, `409 REFUND_QUANTITY`, `409 NOT_PAID`, `409 INVALID_TRANSITION`, `409 INSUFFICIENT_BALANCE`, `422 ACCOUNT_NOT_IN_POS`, `409 IDEMPOTENCY_CONFLICT`.

### 3.8 Payments

For dine-in: split tender and split checks. The server moves the order when the balance reaches zero.

#### POST `/orders/:id/payments`

**Take payment.** Header Idempotency-Key required. Each payment names a financial account linked to this POS. A cash account may take more than the balance and returns change; card, wallet and bank accounts may not, and need a reference. Each payment adds to its account balance. For dine-in. A part of the bill can be paid without a split. Pass checkId to pay one check of a split; a check is paid in full. When the bill is split, a payment without checkId must cover everything left. When nothing is left to pay, the order completes and the table is free. Any open session can take the payment.

Request:

```json
{
  "checkId": "ck1…",
  "payments": [
    { "financialAccountId": "fa1…", "amount": "100.00", "tendered": "100.00" },
    { "financialAccountId": "fa2…", "amount": "28.80", "reference": "TRX-88123" }
  ]
}
```

Response:

```json
{
  "id": "9d2…",
  "paymentStatus": "partial",
  "paidAmount": "128.80",
  "totalAmount": "441.20",
  "balance": "312.40",
  "change": "0.00",
  "status": "billing",
  "tableFreed": false,
  "checks": [
    {
      "id": "ck1…",
      "number": 1,
      "label": "Check 1",
      "total": "128.80",
      "balance": "0.00",
      "status": "paid",
      "paidAt": "2026-12-14T14:00:00Z",
      "items": [ { "orderItemId": "oi1…", "quantity": 1 } ]
    },
    {
      "id": "ck2…",
      "number": 2,
      "label": "Check 2",
      "total": "312.40",
      "balance": "312.40",
      "status": "unpaid",
      "paidAt": null,
      "items": [ { "orderItemId": "oi1…", "quantity": 1 } ]
    }
  ],
  "printJobs": [
    {
      "printerId": null,
      "type": "receipt",
      "copies": 1,
      "lines": [ { "text": "Keeto Grill", "bold": true, "size": 2 }, { "text": "Nasr City" } ]
    }
  ]
}
```

Errors: `409 SESSION_NOT_OPEN`, `422 SESSION_REQUIRED`, `422 ACCOUNT_NOT_IN_POS`, `422 PAYMENT_EXCEEDS_BALANCE`, `422 REFERENCE_REQUIRED`, `422 PAYMENT_REQUIRED`, `422 CHECK_REQUIRED`, `409 UNSENT_ITEMS`, `409 ORDER_EMPTY`, `409 ALREADY_PAID`, `409 IDEMPOTENCY_CONFLICT`.

#### POST `/orders/:id/split`

**Split the bill.** Three modes: { mode: items, checks }, { mode: equal, parts: 3 }, or { mode: none } to go back to one bill. What was already paid stays; only the rest is split. By items, every item must be on a check exactly once. After a payment by amount, only equal parts are possible.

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

Response:

```json
{
  "id": "9d2…",
  "checks": [
    {
      "id": "ck1…",
      "number": 1,
      "label": "Check 1",
      "total": "128.80",
      "balance": "128.80",
      "status": "unpaid",
      "paidAt": null,
      "items": [ { "orderItemId": "oi1…", "quantity": 1 } ]
    },
    {
      "id": "ck2…",
      "number": 2,
      "label": "Check 2",
      "total": "312.40",
      "balance": "312.40",
      "status": "unpaid",
      "paidAt": null,
      "items": [ { "orderItemId": "oi1…", "quantity": 1 } ]
    }
  ]
}
```

Errors: `422 SPLIT_QUANTITY_MISMATCH`, `409 ALREADY_PAID`, `409 UNSENT_ITEMS`.

### 3.9 Tables

Uses existing halls and hall_tables. Opening a table is POST /orders with orderType dine_in.

#### GET `/tables`

**Table map.** state is free, occupied, billing (the check was printed) or reserved (the admin marked it occupied; it can still be opened). Tables that are switched off are left out. Merged tables all show the same order: isMerged is true, mergedWith lists the other tables, and isMainTable is true on the table that holds the order (null when not merged). Count the order total once.

| **Query** | **Type** | **Notes** |
|---|---|---|
| `hallId` | uuid | Optional |

Response:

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
          "isMerged": true,
          "isMainTable": true,
          "mergedWith": [ { "id": "t6…", "number": "T6", "hallId": "h1…" } ],
          "order": {
            "id": "9d2…",
            "orderNumber": "POS-9D2B51C0D1E2",
            "dailyOrderNumber": 19,
            "guests": 3,
            "openedAt": "2026-12-14T13:10:00Z",
            "totalAmount": "640.00",
            "paymentStatus": "unpaid",
            "captainName": "Karim",
            "customerName": null
          }
        },
        {
          "id": "t6…",
          "number": "T6",
          "capacity": 2,
          "state": "occupied",
          "isMerged": true,
          "isMainTable": false,
          "mergedWith": [ { "id": "t5…", "number": "T5", "hallId": "h1…" } ],
          "order": {
            "id": "9d2…",
            "orderNumber": "POS-9D2B51C0D1E2",
            "dailyOrderNumber": 19,
            "guests": 3,
            "openedAt": "2026-12-14T13:10:00Z",
            "totalAmount": "640.00",
            "paymentStatus": "unpaid",
            "captainName": "Karim",
            "customerName": null
          }
        },
        {
          "id": "t7…",
          "number": "T7",
          "capacity": 2,
          "state": "free",
          "isMerged": false,
          "isMainTable": null,
          "mergedWith": [],
          "order": null
        }
      ]
    }
  ]
}
```

#### POST `/orders/:id/move-table`

**Move to another table.** Items, rounds, payments and split checks stay on the order. The old table becomes free and the new one occupied. The new table must be free, active, in this branch and big enough for the guests. Tables merged with the order stay with it and their chairs count too. The order can also move to one of them. Nothing is printed for the kitchen.

Request:

```json
{ "toTableId": "t6…" }
```

Response:

```json
{
  "id": "9d2…",
  "tableId": "t6…",
  "table": { "id": "t6…", "number": "T6", "hallId": "h1…", "hallName": "Main hall" }
}
```

Errors: `409 TABLE_OCCUPIED`, `409 TABLE_INACTIVE`, `422 TABLE_CAPACITY_EXCEEDED`.

#### POST `/orders/:id/merge`

**Merge tables.** Items of the source orders move into this one. Sources close as merged, but their tables stay busy with this order until it is paid or cancelled. GET /tables shows them as merged. The guests are added together. The answer is the full order. A source that is partly paid is refused: merge the other order into it instead.

Request:

```json
{ "sourceOrderIds": [ "9d3…" ] }
```

Response is the **Order object** (section 3.0), with:

```json
{
  "id": "9d2…",
  "orderNumber": "POS-9D2B51C0D1E2",
  "orderType": "dine_in",
  "status": "open",
  "paymentStatus": "unpaid",
  "dineIn": {
    "table": { "id": "t5…", "number": "T5", "hallId": "h1…", "hallName": "Main hall" },
    "guests": 3,
    "captain": { "id": "cp1…", "name": "Karim" },
    "mergedIntoId": null,
    "mergedTables": [],
    "checks": []
  },
  "paidAmount": "0.00",
  "balance": "235.98",
  "payments": [],
  "mergedOrderIds": [ "9d3…" ]
}
```

Errors: `409 ALREADY_PAID`.

#### POST `/orders/:id/release-table`

**Give back a merged table.** The guests left one of the merged tables before paying, so it becomes free now. :id is the order that stays. Items and guests do not change. The main table of the order can not be given back: move the order instead.

Request:

```json
{ "tableId": "t6…" }
```

Response:

```json
{
  "id": "9d2…",
  "tableId": "t6…",
  "table": { "id": "t5…", "number": "T5", "hallId": "h1…", "hallName": "Main hall" },
  "mergedTables": []
}
```

Errors: `409 TABLE_NOT_MERGED`, `409 INVALID_TRANSITION`.

#### POST `/orders/:id/print-check`

**Print the check.** Works for dine-in, takeaway and delivery. A dine-in order moves to billing; other types keep their status. A split bill prints one paper for each unpaid check, or only checkId.

Request:

```json
{ "checkId": null }
```

Response:

```json
{
  "id": "9d2…",
  "status": "billing",
  "printJobs": [
    {
      "printerId": null,
      "type": "check",
      "copies": 1,
      "lines": [ { "text": "Keeto Grill", "bold": true, "size": 2 }, { "text": "Nasr City" } ]
    }
  ]
}
```

Errors: `409 UNSENT_ITEMS`, `409 ORDER_EMPTY`.

### 3.10 Delivery

The restaurant own drivers. They use the same driver app: picking up and delivering there moves the POS order too.

#### GET `/delivery-men`

**Drivers of the branch.** The restaurant own active drivers. cashOnHand is the cash of delivered POS orders of this branch that was not collected yet.

| **Query** | **Type** | **Notes** |
|---|---|---|
| `available` | bool | true: only drivers with no active order |

Response:

```json
[
  {
    "id": "dm3…",
    "name": "Hassan",
    "phone": "0111 555 0199",
    "image": null,
    "isOnline": true,
    "activeOrders": 1,
    "cashOnHand": "340.00"
  }
]
```

#### POST `/orders/:id/assign`

**Assign or change the driver.** Before the driver picks the order up. The driver gets a push notification. Shipping companies and automatic dispatch are not built for POS orders.

Request:

```json
{ "deliveryManId": "dm3…" }
```

Response:

```json
{ "id": "8c1e…", "shippingStatus": "assigned", "deliveryManId": "dm3…" }
```

Errors: 404 driver not in this branch, `409 INVALID_TRANSITION`.

#### POST `/delivery-men/assign-orders`

**Assign many orders to a driver.** Up to 50 orders. All are assigned, or none. The same rules as /orders/:id/assign, and the driver gets one push. The orders keep their status; the driver app or the cashier moves them to out_for_delivery. cashToCollect is what the driver must bring back, paidAmount is already paid.

Request:

```json
{ "deliveryManId": "dm3…", "orderIds": [ "8c1e…", "9d2f…" ] }
```

Response:

```json
{
  "deliveryManId": "dm3…",
  "deliveryManName": "Hassan",
  "ordersCount": 2,
  "cashToCollect": "260.00",
  "paidAmount": "180.00",
  "orders": [
    {
      "id": "8c1e…",
      "orderNumber": "POS-8C1E40A1B2C3",
      "dailyOrderNumber": 41,
      "status": "ready",
      "shippingStatus": "assigned",
      "totalAmount": "260.00",
      "paymentStatus": "unpaid"
    },
    {
      "id": "9d2f…",
      "orderNumber": "POS-9D2F40A1B2C3",
      "dailyOrderNumber": 42,
      "status": "ready",
      "shippingStatus": "assigned",
      "totalAmount": "180.00",
      "paymentStatus": "paid"
    }
  ]
}
```

Errors: 404 driver not in this branch, or order not found, `409 INVALID_TRANSITION` (says which order), `409 ONLINE_ORDER`.

#### GET `/delivery-men/collect-cash`

**Cash with the drivers.** Cash on delivery POS orders of the branch, grouped by driver. Orders paid at checkout are not in it. cashOnHand is the cash of delivered orders, onTheWayCash of orders still out for delivery. With status=collected it lists the last 100 collected orders, and the totals are ordersCount and collectedCash.

| **Query** | **Type** | **Notes** |
|---|---|---|
| `deliveryManId` | uuid | Optional. One driver |
| `status` | enum | pending (default) \| collected |

Response:

```json
{
  "summary": {
    "ordersCount": 1,
    "cashOnHand": "260.00",
    "onTheWayCash": "0.00",
    "totalCash": "260.00"
  },
  "deliveryMen": [
    {
      "id": "dm3…",
      "name": "Hassan",
      "phone": "0111 555 0199",
      "image": null,
      "ordersCount": 1,
      "cashOnHand": "260.00",
      "onTheWayCash": "0.00",
      "totalCash": "260.00",
      "orders": [
        {
          "id": "8c1e…",
          "orderNumber": "POS-8C1E40A1B2C3",
          "dailyOrderNumber": 41,
          "status": "delivered",
          "paymentStatus": "unpaid",
          "totalAmount": "260.00",
          "createdAt": "2026-12-14T14:20:00Z",
          "deliveredAt": "2026-12-14T15:05:00Z",
          "cashCollectedAt": null,
          "customerName": "Mona Adel",
          "customerPhone": "01005550123",
          "collectedAmount": null
        }
      ]
    }
  ]
}
```

#### POST `/delivery-men/collect-cash`

**Collect cash of many orders.** Header Idempotency-Key required. The driver hands over the full cash of the chosen orders. It enters the cash account of the drawer of the chosen session, one movement per order, and each order becomes paid and completed. All of them, or none. Works on delivered and out_for_delivery. If the driver brings less than an order total, collect that order alone with /orders/:id/collect-cash and a note. Online orders are collected from the admin panel.

Request:

```json
{ "deliveryManId": "dm3…", "orderIds": [ "8c1e…" ], "note": "" }
```

Response:

```json
{
  "deliveryManId": "dm3…",
  "ordersCount": 1,
  "amount": "260.00",
  "financialAccount": { "id": "fa1…", "name": "Cash - Front counter", "type": "cash" },
  "orders": [
    {
      "id": "8c1e…",
      "orderNumber": "POS-8C1E40A1B2C3",
      "dailyOrderNumber": 41,
      "amount": "260.00",
      "status": "completed",
      "paymentStatus": "paid",
      "cashCollectedAt": "2026-12-14T15:20:00Z"
    }
  ]
}
```

Errors: `409 SESSION_NOT_OPEN`, `422 SESSION_REQUIRED`, `409 WRONG_DRIVER`, `409 CASH_ALREADY_COLLECTED`, `409 ALREADY_PAID`, `409 INVALID_TRANSITION`, `409 ONLINE_ORDER`.

#### POST `/orders/:id/collect-cash`

**Collect cash of one order.** Header Idempotency-Key required. Adds the cash to the drawer of the chosen session and completes the order. Any session of the branch can collect it. Without amount, the whole order total is collected; less than the total needs a note, and paymentStatus becomes partial. Works on delivered and out_for_delivery.

Request:

```json
{ "amount": "260.00", "note": "" }
```

Response:

```json
{
  "id": "8c1e…",
  "amount": "260.00",
  "isCashCollected": true,
  "cashCollectedAt": "2026-12-14T15:20:00Z",
  "status": "completed",
  "paymentStatus": "paid"
}
```

Errors: `409 SESSION_NOT_OPEN`, `422 SESSION_REQUIRED`, `409 CASH_ALREADY_COLLECTED`, `409 ALREADY_PAID`, `409 INVALID_TRANSITION`, `422 AMOUNT_MISMATCH` (note required), `422 PAYMENT_EXCEEDS_BALANCE`.

### 3.11 Printing

The server builds print content; the app sends it to the printer. Reprints use the same call.

#### GET `/orders/:id/receipt`

**Receipt (PDF).** The receipt, or the check of a dine-in order that is not paid, as a PDF for an 80 mm printer in the design of the admin receipt. The answer is the PDF file, not JSON.

| **Query** | **Type** | **Notes** |
|---|---|---|
| `lang` | enum | ar (default) \| en |
| `checkId` | uuid | Optional. One part of a split bill |

Errors: `409 ONLINE_ORDER`.

#### GET `/orders/:id/kitchen-receipt`

**Kitchen ticket (PDF).** The same design without any prices. The answer is the PDF file. Use the pdfUrl of the print job.

| **Query** | **Type** | **Notes** |
|---|---|---|
| `lang` | enum | ar (default) \| en |
| `round` | int | Optional. One round |
| `void` | text | all for a cancelled order, or id:quantity with commas |
| `reason` | text | Printed on a void ticket |

Errors: `409 ONLINE_ORDER`, 404 nothing to print.

#### GET `/orders/:id/print`

**Get print jobs.** pdfUrl is the same paper as a PDF: receipts, checks, kitchen and void tickets have it, reports do not. round is only on kitchen tickets. bold and size can be missing on a line: then it is normal text.

| **Query** | **Type** | **Notes** |
|---|---|---|
| `type` | enum | receipt\|kitchen\|void |
| `round` | int | Dine-in kitchen tickets. Leave out for all rounds |

Response:

```json
{
  "printJobs": [
    {
      "printerId": "pr1…",
      "type": "kitchen",
      "copies": 1,
      "round": 2,
      "pdfUrl": "/api/pos/orders/9d2…/kitchen-receipt?round=2",
      "lines": [
        { "text": "#19  T5  ROUND 2", "bold": true, "size": 2 },
        { "text": "1 x Mixed grill", "bold": true },
        { "text": "  Well done" }
      ]
    }
  ]
}
```

### 3.12 Reports

X report lives under sessions. The day report sums all sessions of the branch and shows each cashier with their own cash.

#### GET `/reports/day`

**Z report for a day.** All sessions of the branch that were opened on this business day, for every cashier. The day starts when the daily order number restarts, so a session that runs past midnight stays whole. An order counts in the session that created it; money counts in the session that received or returned it. sales leaves out open tables, cancelled and merged orders. While a session is still open, countedCash is null and the slip says NOT FINAL.

Permission: `pos.reports.view`

| **Query** | **Type** | **Notes** |
|---|---|---|
| `date` | YYYY-MM-DD | Optional. Default: the current business day |
| `shiftId` | uuid | Optional. Only this shift |

Response:

```json
{
  "date": "2026-12-14",
  "from": "2026-12-13T22:00:00Z",
  "to": "2026-12-14T22:00:00Z",
  "sessions": 2,
  "openSessions": 0,
  "openingDifference": "0.00",
  "openingDifferenceType": "balanced",
  "expectedCash": "714.16",
  "countedCash": "709.16",
  "cashDifference": "5.00",
  "cashDifferenceType": "shortage",
  "byCashier": [
    {
      "cashierManId": "cm2…",
      "name": "Ahmed",
      "cashierShiftId": "cs8…",
      "shiftName": "Morning",
      "sessions": 1,
      "openSessions": 0,
      "orders": 5,
      "sales": "308.26",
      "openingDifference": "0.00",
      "openingDifferenceType": "balanced",
      "expectedCash": "575.08",
      "countedCash": "570.08",
      "cashDifference": "5.00",
      "cashDifferenceType": "shortage"
    }
  ],
  "sessionList": [
    {
      "id": "s19…",
      "number": "S-0142",
      "status": "closed",
      "branchId": "b1…",
      "branchName": "Nasr City",
      "cashPointId": "c1…",
      "cashPointName": "Front counter",
      "cashierManId": "cm2…",
      "cashierName": "Ahmed",
      "cashierShiftId": "cs8…",
      "shiftName": "Morning",
      "openedAt": "2026-12-14T06:01:00Z",
      "closedAt": "2026-12-14T14:05:00Z",
      "sales": { "count": 5, "gross": "333.34", "refunded": "25.08", "net": "308.26" },
      "openingCash": "500.00",
      "openingDifference": "0.00",
      "openingDifferenceType": "balanced",
      "expectedCash": "575.08",
      "countedCash": "570.08",
      "cashDifference": "5.00",
      "cashDifferenceType": "shortage"
    }
  ],
  "printJobs": [
    {
      "printerId": null,
      "type": "z_report",
      "copies": 1,
      "lines": [ { "text": "Keeto Grill", "bold": true, "size": 2 }, { "text": "Nasr City" } ]
    }
  ]
}
```

Plus all the **Sales fields** (section 3.0).

## PART 4: ERRORS AND REALTIME

#### 4.1 Error reasons

| **HTTP** | **Reason** | **When** | **App should** |
|---|---|---|---|
| 409 | `TABLE_NOT_MERGED` | Giving back a table that is not merged with this order, or its main table | Reload the table map |
| 409 | `SESSION_NOT_OPEN` | Order, payment or cash call without an open session | Open the session screen |
| 422 | `SESSION_REQUIRED` | Several sessions are open and X-Session-Id is missing | Ask the cashier which drawer to use |
| 409 | `SHIFT_TIME_NOT_ENDED` | Continue called before the shift time ended | Ignore |
| 409 | `CASH_POINT_IN_USE` | The cash point already has an open session | Pick another cash point |
| 400 | `CASH_POINT_REQUIRED` | Starting a shift without cashPointId when the branch has several POS, or none | Show the returned list |
| 409 | `CASH_POINT_INACTIVE` | The cash point was switched off by the admin | Pick another cash point |
| 409 | `ACCOUNT_SHARED` | This POS shares its cash account with another POS | Ask the admin to give it its own cash account |
| 409 | `INSUFFICIENT_BALANCE` | Cash out or a cash refund is more than the drawer holds | Lower the amount |
| 403 | `CASHIER_NOT_LINKED` | An old cashier account that is not in /cashier-men | Ask the admin to create the cashier again |
| 409 | `OPEN_ORDERS_EXIST` | Closing a session whose tables are still open | List them. To hand them over, close again with leaveOpenOrders: true |
| 409 | `UNSENT_ITEMS` | Printing the check, splitting or paying with items the kitchen did not get | Send or remove them |
| 409 | `ORDER_EMPTY` | Printing the check or paying with no items | Add items or cancel the order |
| 409 | `TABLE_INACTIVE` | The table or its hall is switched off | Refresh the table map |
| 409 | `ITEM_NOT_SENT` | Voiding an item that was not sent | Change or remove it |
| 409 | `VOID_QUANTITY` | More than what can still be voided | Use the returned available quantity |
| 422 | `CHECK_REQUIRED` | Part payment on a split bill without checkId | Choose a check, or pay everything |
| 422 | `CUSTOMER_REQUIRED` | Delivery without a customer | Open the customer screen |
| 422 | `ADDRESS_REQUIRED` | Delivery checkout without an address | Choose or add an address |
| 409 | `CUSTOMER_BLOCKED` | The restaurant or Keeto blocked this customer | Ask the admin |
| 409 | `CUSTOMER_HAS_ACCOUNT` | Changing data the customer saved online | Add a new address instead |
| 409 | `DRIVER_REQUIRED` | Sending a delivery out without a driver | Open the driver list |
| 403 | `SHIFT_NOT_AVAILABLE` | No active shift fits the time now, or the shiftId sent can not start now. Lists the shifts with id, times, canStartFrom and canStart | Show the shifts with canStart, or when the next one opens |
| 409 | `CASHIERS_STILL_WORKING` | Admin closes a whole shift while cashiers are still working in it. Lists them with their open sessions | Show the list; each cashier closes their own shift |
| 409 | `SHIFT_ALREADY_CLOSED` | The whole shift was already closed for that day | Show closedAt |
| 409 | `SHIFT_ALREADY_STARTED` | The cashier already has an open shift | Continue the returned shift |
| 409 | `SHIFT_NOT_STARTED` | Opening a session before starting a shift, or the admin closes a whole shift that no cashier has worked | Show the start shift screen |
| 409 | `SESSION_STILL_OPEN` | Logout while a session is open | Close the session first |
| 409 | `MODULE_INACTIVE` | The order type or platform is switched off | Refresh bootstrap |
| 409 | `CART_CHANGED` | Another terminal changed the cart first | Show the returned cart and try again |
| 409 | `CART_NOT_ACTIVE` | Cart is abandoned or expired | Start a new cart |
| 409 / 400 | `PHONE_EXISTS` | Another customer already has this phone | Select the returned customer |
| 409 | `WRONG_DRIVER` | Collecting the cash of an order that is with another driver | Refresh the driver list |
| 409 | `CASH_ALREADY_COLLECTED` | Collecting the same delivery cash twice | Refresh the order |
| 422 | `REFERENCE_REQUIRED` | Card, wallet or bank payment without a reference | Ask for the transaction number |
| 422 | `SPLIT_QUANTITY_MISMATCH` | Split items do not add up to the order | Fix the split |
| 409 | `CART_EMPTY` | Hold, print or checkout with no items | Add items or abandon |
| 409 | `CART_CONVERTED` | Cart already became an order | Open the returned orderId |
| 422 | `TABLE_CAPACITY_EXCEEDED` | More guests than the capacity of the table. details has capacity and guests | Choose a bigger table |
| 400 | `VOID_REASON_REQUIRED` | Removing an item or a cart that is in the kitchen without a reason | Ask for the reason |
| 409 | `TABLE_OCCUPIED` | Opening or moving to a busy table | Refresh the table map |
| 409 | `ITEM_ALREADY_SENT` | Editing a sent item | Offer void instead |
| 409 | `NOTHING_TO_SEND` | Send with no new items | Ignore |
| 409 | `INVALID_TRANSITION` | Status change not allowed | Refresh the order |
| 409 | `NOT_PAID` | Completing an unpaid order | Open payment |
| 409 | `ALREADY_PAID` | Discount, merge or split after payment | Refund flow instead |
| 409 | `PRICE_CHANGED` | expectedTotal differs from the server total at checkout | Show the new total and confirm |
| 409 | `IDEMPOTENCY_CONFLICT` | Same key, different body | Generate a new key |
| 400 | `IDEMPOTENCY_KEY_REQUIRED` | The Idempotency-Key header is missing | Send a new UUID for each payment or refund |
| 400 | `PLATFORM_PAYS_LATER` | Payments sent for a platform with due on | Send no payments |
| 409 | `ALREADY_REFUNDED` | Nothing is left to refund | Refresh the order |
| 409 | `REFUND_QUANTITY` | More than the quantity that can still be refunded | Use the returned available quantity |
| 409 | `ONLINE_ORDER` | A POS action on an online order | Change it from the admin panel |
| 409 | `POS_ORDER` | The admin panel tried to change the status of a POS order | Change it from the POS |
| 422 | `FOOD_UNAVAILABLE` | Item off, out of stock, or its choices are not valid (size, add-ons, weight) | Show the message and fix or remove the item |
| 422 | `OUT_OF_ZONE` | Address outside delivery zones | Switch to takeaway or another address |
| 422 | `PAYMENT_REQUIRED` | Takeaway checkout without full payment | Open payment |
| 422 | `COUPON_INVALID` | Coupon expired, unknown or not allowed | Remove the coupon |
| 422 | `ACCOUNT_NOT_IN_POS` | Financial account is inactive or not linked to this POS | Refresh bootstrap |
| 422 | `PAYMENT_EXCEEDS_BALANCE` | Non-cash amount over the balance | Lower the amount |
| 422 | `DISCOUNT_LIMIT` | Manual discount above the setting | Ask a manager |
| 422 | `AMOUNT_MISMATCH` | Collected cash differs from due | Add a note |
| 403 | `PERMISSION_DENIED` | Missing POS permission | Ask for a manager login |
| 400 | `USER_NAME_EXISTS` | Admin: userName belongs to another cashier | Ask for another one |
| 400 | `EMAIL_EXISTS` | Admin: email belongs to another cashier | Ask for another one |
| 409 | `NAME_EXISTS` | Admin: a platform with this name exists | Use another name |
| 422 | `PLATFORM_TAKEAWAY_ONLY` | A platform on an order that is not takeaway | Switch to takeaway or remove the platform |
| 409 | `LAST_ACTIVE_MODULE` | Admin: closing the last open module of a branch (lists the branches) | Keep one module open |
| 409 | `GROUP_MODULE_IN_USE` | Admin: deleting a platform with orders or payments | Make it inactive |
| 409 | `PAYMENT_EXCEEDS_DUE` | Admin: platform payment above what it owes | Show totalRemaining |
| 409 | `POS_SESSION_OPEN` | Admin: changing a POS while a cashier has a session on it | Close the session first |
| 409 | `POS_HAS_MOVEMENTS` | Admin: deleting or moving a POS with cash movements | Deactivate it |
| 409 | `CASHIER_HAS_SHIFTS` | Admin: deleting a cashier who worked shifts | Deactivate the account |
| 409 | `ACCOUNT_IN_USE` | Admin: the account is already the cash account of a POS | Choose another account |
| 400 | `ACCOUNT_TYPE_MISSING` | Admin: linking an account that has no type | Set its type first |
| 400 | `CASH_ACCOUNT_NOT_SHAREABLE` | Admin: linking a cash account to another POS | Link card, wallet or bank accounts only |
| 409 | `ALREADY_OWN_ACCOUNT` | Admin: the POS already has its own cash account | Nothing to do |
| 409 | `BALANCE_READ_ONLY` | Admin: editing a balance directly | Use the balance adjustment |

#### 4.2 Realtime events

Each terminal joins the room of its branch after login.

| **Event** | **Payload** | **When** |
|---|---|---|
| `shift.ended` | `{ cashierShiftId, shiftId, name, status, startedAt, expectedEndAt, endedAt, timeEnded, continued, overtimeMinutes, openSessions }` | Built. Shift time ended and the cashier is still open. Sent once, over the socket, to that cashier only. The app shows the dialog: Continue or Close shift |
| `cart.updated` | `{ id, label, status, orderStatus, version }` | Built. Cart sent to the kitchen, ready, held, resumed, converted or abandoned; refreshes the held list on every terminal |
| `order.created` | `{ id, orderNumber, dailyOrderNumber, orderType, source }` | Built for POS orders. Refreshes the order list on every terminal of the branch |
| `order.updated` | `{ id, status, paymentStatus }` | Built for POS orders. Any status or payment change |
| `order.assigned` | `{ id, deliveryManId }` | Built. Driver chosen or changed (the driver also gets a push notification) |
| `table.updated` | `{ tableId, state, orderId }` | Built. Table opened, moved, merged, billed or freed. Merged tables get one event each, with the same orderId |
| `kitchen.round` | `{ orderId or cartId, round, printerIds }` | Built. Items sent, so a kitchen display can show them |
| `menu.updated` | `{ changedAt }` | Built. Something in the menu may have changed: an admin or SuperAdmin edit, or an offer or discount that started or ended. Sent to every terminal of the restaurant (of all restaurants for a SuperAdmin edit or a discount), up to 2 seconds after the change; many edits in a row send one. Call /menu again, and compare version to skip redrawing the menu |
| `bootstrap.updated` | `{ changedAt }` | Built. Something in /bootstrap may have changed: shifts, POS, financial accounts, order types, platforms, captains or the branch. Sent to every terminal of the restaurant up to 2 seconds after the edit (of all restaurants when the SuperAdmin edits a branch). Also sent at once to the branch when a session opens or closes, because inUse changed. Call /bootstrap again. A platform or branch edit sends menu.updated too |
| `session.closed` | `{ sessionId, cashPointId, cashierManId }` | Built. A session was closed. Sent to every terminal of the branch: that POS is free now, and the cashier's other terminals drop the session |

## PART 5: DECISIONS AND PENDING ITEMS

### Decided (from the POS edits file and your answers)

1. Login takes one `identifier`: phone, `userName` or email. Each is unique across all restaurants.
2. `restaurantId` is inside `restaurant`, and `branchId` is inside `branch`.
3. `/auth/me` is now `/auth/profile`.
4. The app doesn't cache the data.
5. Login does not start the shift, and choosing it is optional. Without `shiftId`, `POST /shifts/start` picks the shift whose time is now (if two fit, the one that starts later), starts it and opens the first session in the same call. `POST /shifts/close` or logout closes it. Closing a session does not.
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
17. A walk-in order has no customer: `orders.user_id` can be empty.
18. A coupon limited per customer needs a customer on the cart. It is refused for a walk-in.
19. Online and POS orders stay in one `orders` table. What only a POS order has is in `pos_order_details`, one row per POS order.
20. A delivery is paid in full at checkout or in full on delivery, never partly.
21. Cash still with drivers doesn't block closing a session. Any later session of the branch can collect it.
22. A partial refund doesn't return the delivery fee. Refunding everything does.
23. An item on a table keeps the price it had when it was added.
24. A session with open tables can close only with `leaveOpenOrders: true`. Any other session can take their payment.
25. A check can't be printed, split or paid while items are waiting to be sent to the kitchen.
26. In reports, an order counts in the session that created it, and money counts in the session that received it. A day is the sum of the sessions opened in it, and starts when the daily order number restarts.

### Not built yet

1. Manual discount.
2. Dine-in: service charge, coupons, a captain login, and ordering from the table QR.
3. Shipping companies and automatic dispatch for POS deliveries, and loyalty points for POS orders.
4. Printers have no category or role. `printerId` is filled only when the branch has one printer; otherwise it is `null` and the app chooses.
