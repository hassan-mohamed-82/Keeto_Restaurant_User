# Compare Report API (تقرير المقارنة)

Compares **two single days**: what happened on `startDate` against what happened on `endDate`.
For example, a Saturday against another Saturday. It is **not** a date range: days between the two are not counted.

**Access:** admin token (`Authorization: Bearer <token>`) with `report` → `read` permission.

## 1. What you send

```
GET /report/compare?startDate=2026-12-19&endDate=2026-12-26
```

No body. Everything is in the query string.

| Field | Required | Format | Meaning |
|---|---|---|---|
| `startDate` | yes | `YYYY-MM-DD` | First day (Cairo time) |
| `endDate` | yes | `YYYY-MM-DD` | Second day, compared with the first |
| `branchId` | no | id | One branch only. A branch user always gets their own branch |
| `foodIds` | no | `id1,id2` | Only orders containing these foods |
| `page` | no | number, default 1 | Page of the `items` list |
| `limit` | no | 1 to 100, default 10 | Items per page |

## 2. What you get back

Sample data. Saturday 19 December against Saturday 26 December, with `limit=1`.

```json
{
  "success": true,
  "data": {
    "message": "Compare report fetched successfully",
    "data": {
      "restaurant": { "id": "restaurant-id", "name": "My Restaurant" },
      "branch": null,
      "filters": { "foodIds": [] },

      "startDate": {
        "date": "2026-12-19",
        "weekday": "saturday",
        "summary": {
          "newUsers": 2,
          "orders": 2,
          "guestOrders": 0,
          "grossRevenue": "230.00",
          "averageOrderGross": "115.00",
          "averageNewUserGross": "115.00",
          "offerOrders": 1,
          "offerUnits": 1,
          "offerRevenue": "90.00",
          "offerRevenueShare": 39.13,
          "totalDiscount": "10.00"
        },
        "unattributedOfferOrders": 0
      },

      "endDate": {
        "date": "2026-12-26",
        "weekday": "saturday",
        "summary": {
          "newUsers": 1,
          "orders": 2,
          "guestOrders": 0,
          "grossRevenue": "350.00",
          "averageOrderGross": "175.00",
          "averageNewUserGross": "160.00",
          "offerOrders": 2,
          "offerUnits": 4,
          "offerRevenue": "340.00",
          "offerRevenueShare": 97.14,
          "totalDiscount": "20.00"
        },
        "unattributedOfferOrders": 0
      },

      "changes": {
        "newUsers": { "difference": -1, "percent": -50 },
        "orders": { "difference": 0, "percent": 0 },
        "guestOrders": { "difference": 0, "percent": null },
        "grossRevenue": { "difference": 120, "percent": 52.17 },
        "averageOrderGross": { "difference": 60, "percent": 52.17 },
        "averageNewUserGross": { "difference": 45, "percent": 39.13 },
        "offerOrders": { "difference": 1, "percent": 100 },
        "offerUnits": { "difference": 3, "percent": 300 },
        "offerRevenue": { "difference": 250, "percent": 277.78 },
        "offerRevenueShare": { "difference": 58.01, "percent": 148.25 },
        "totalDiscount": { "difference": 10, "percent": 100 }
      },

      "items": {
        "data": [
          {
            "foodId": "f1",
            "name": "Burger",
            "nameAr": "برجر",
            "startDate": { "quantity": 1, "revenue": "90.00" },
            "endDate": { "quantity": 2, "revenue": "180.00" },
            "change": {
              "quantity": { "difference": 1, "percent": 100 },
              "revenue": { "difference": 90, "percent": 100 }
            }
          }
        ],
        "pagination": { "page": 1, "limit": 1, "totalItems": 2, "totalPages": 2 }
      },

      "offers": [
        {
          "offerId": "o1",
          "type": "bundle",
          "name": "Burger Offer",
          "nameAr": "عرض البرجر",
          "startDate": { "units": 1, "revenue": "90.00" },
          "endDate": { "units": 2, "revenue": "180.00" },
          "change": {
            "units": { "difference": 1, "percent": 100 },
            "revenue": { "difference": 90, "percent": 100 }
          }
        },
        {
          "offerId": "f2",
          "type": "food",
          "name": "Pizza",
          "nameAr": "بيتزا",
          "startDate": { "units": 0, "revenue": "0.00" },
          "endDate": { "units": 2, "revenue": "160.00" },
          "change": {
            "units": { "difference": 2, "percent": null },
            "revenue": { "difference": 160, "percent": null }
          }
        }
      ]
    }
  }
}
```

`changes` is always **`endDate` minus `startDate`**: a positive number means the second day was higher.

## 3. Fields

| Field | Arabic | Meaning |
|---|---|---|
| `newUsers` | العملاء الجدد | Customers whose first order at the restaurant (any branch) is on that day |
| `orders` | عدد الطلبات | All counted orders |
| `guestOrders` | طلبات بدون حساب | Orders without an account |
| `grossRevenue` | الإيرادات العامة | Paid total, with delivery and tax, minus POS refunds |
| `averageOrderGross` | متوسط إيراد الطلب | `grossRevenue` / `orders` |
| `averageNewUserGross` | متوسط إيراد العميل الجديد | Revenue of new customers' orders / `newUsers` |
| `offerOrders` | طلبات بها عروض | Orders that contain an offer |
| `offerUnits` | وحدات العروض | Bundles sold, plus quantity of foods sold at an offer or discount price |
| `offerRevenue` | إيرادات العروض | Value of offer lines, before coupons and order discounts |
| `offerRevenueShare` | نسبة إيرادات العروض | `offerRevenue` / `grossRevenue` × 100 |
| `totalDiscount` | إجمالي الخصومات | Money taken off: food and restaurant discounts, offer prices, coupons and first-order discounts |

## Offers

Three kinds are counted, shown by `type` in `offers`:

| `type` | What it is | `offerId` is |
|---|---|---|
| `bundle` | An offer made of several foods at one price | the offer id |
| `food` | A food with its own offer price | the food id |
| `discount` | A food sold with a discount (its own, or a restaurant / global discount) | the food id |

Order lines do not record why they were cheaper, so:

- A `food` sale is a line charged the food's **current** offer price.
- A `discount` sale is a line of a food in the discount saved on the order, or a line charged the currently discounted price (POS orders).

A past sale can be **missed** if the offer or discount was later changed or removed, or if a delivery-platform price markup was applied.

**Discount value.** Checkout takes a food or restaurant discount off the item price, so the order itself shows `discountAmount: "0.00"`. The report works the value out: a 60 discount on 2 items charged 165 each gives `totalDiscount: "120.00"`, with `offerUnits: 2` and `offerRevenue: "330.00"`.

- Money is a string (`"350.00"`). Counts and percentages are numbers.
- `percent` is `null` when the `startDate` value is 0.
- `unattributedOfferOrders`: offer orders whose offer could not be identified (deleted or edited). Their offer revenue is not counted.
- Cancelled, refunded, failed and unpaid Visa orders are not counted.

## 4. Excel export

```
GET /report/compare/export?startDate=2026-12-19&endDate=2026-12-26&lang=ar
```

Same fields (`page` and `limit` are ignored: the file has all items), plus `lang` = `ar` (default) or `en`.

**Response:** an `.xlsx` file (not JSON) named `compare-report_2026-12-19_2026-12-26.xlsx`, with 3 sheets: الملخص, الأصناف, العروض. Each column is titled with its day and date, such as `السبت 2026-12-19`.

## 5. Errors

```json
{ "success": false, "error": { "code": 400, "message": "Validation failed", "details": [{ "field": "endDate", "message": "Required" }] } }
```

| Code | When |
|---|---|
| 400 | A date is missing or not `YYYY-MM-DD`, unknown `lang`, or bad `page` / `limit` |
| 401 / 403 | Not logged in, no `report` permission, or a branch user asking for another branch |
| 404 | Branch not found |
