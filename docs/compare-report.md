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

## 2. What you get back

Sample data. Saturday 19 December against Saturday 26 December.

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
          "users": 2,
          "orders": 2,
          "guestOrders": 0,
          "grossRevenue": "230.00",
          "averageOrderGross": "115.00",
          "averageUserGross": "115.00",
          "offerOrders": 1,
          "offerUnits": 1,
          "offerRevenue": "90.00",
          "offerRevenueShare": 39.13
        },
        "unattributedOfferOrders": 0
      },

      "endDate": {
        "date": "2026-12-26",
        "weekday": "saturday",
        "summary": {
          "users": 2,
          "orders": 2,
          "guestOrders": 0,
          "grossRevenue": "350.00",
          "averageOrderGross": "175.00",
          "averageUserGross": "175.00",
          "offerOrders": 1,
          "offerUnits": 2,
          "offerRevenue": "180.00",
          "offerRevenueShare": 51.43
        },
        "unattributedOfferOrders": 0
      },

      "changes": {
        "users": { "difference": 0, "percent": 0 },
        "orders": { "difference": 0, "percent": 0 },
        "guestOrders": { "difference": 0, "percent": null },
        "grossRevenue": { "difference": 120, "percent": 52.17 },
        "averageOrderGross": { "difference": 60, "percent": 52.17 },
        "averageUserGross": { "difference": 60, "percent": 52.17 },
        "offerOrders": { "difference": 0, "percent": 0 },
        "offerUnits": { "difference": 1, "percent": 100 },
        "offerRevenue": { "difference": 90, "percent": 100 },
        "offerRevenueShare": { "difference": 12.3, "percent": 31.43 }
      },

      "items": [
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

      "offers": [
        {
          "offerId": "o1",
          "name": "Burger Offer",
          "nameAr": "عرض البرجر",
          "startDate": { "units": 1, "revenue": "90.00" },
          "endDate": { "units": 2, "revenue": "180.00" },
          "change": {
            "units": { "difference": 1, "percent": 100 },
            "revenue": { "difference": 90, "percent": 100 }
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
| `users` | عدد العملاء | Customers with an account who ordered that day |
| `orders` | عدد الطلبات | All counted orders |
| `guestOrders` | طلبات بدون حساب | Orders without an account |
| `grossRevenue` | الإيرادات العامة | Paid total, with delivery and tax, minus POS refunds |
| `averageOrderGross` | متوسط إيراد الطلب | `grossRevenue` / `orders` |
| `averageUserGross` | متوسط إيراد العميل | Revenue of account orders / `users` |
| `offerOrders` | طلبات بها عروض | Orders that contain an offer |
| `offerUnits` | وحدات العروض | Number of offers sold |
| `offerRevenue` | إيرادات العروض | Value of offer lines, before coupons and order discounts |
| `offerRevenueShare` | نسبة إيرادات العروض | `offerRevenue` / `grossRevenue` × 100 |

- Money is a string (`"350.00"`). Counts and percentages are numbers.
- `percent` is `null` when the `startDate` value is 0.
- `unattributedOfferOrders`: offer orders whose offer could not be identified (deleted or edited). Their offer revenue is not counted.
- Cancelled, refunded, failed and unpaid Visa orders are not counted.

## 4. Excel export

```
GET /report/compare/export?startDate=2026-12-19&endDate=2026-12-26&lang=ar
```

Same fields, plus `lang` = `ar` (default) or `en`.

**Response:** an `.xlsx` file (not JSON) named `compare-report_2026-12-19_2026-12-26.xlsx`, with 3 sheets: الملخص, الأصناف, العروض. Each column is titled with its day and date, such as `السبت 2026-12-19`.

## 5. Errors

```json
{ "success": false, "error": { "code": 400, "message": "Validation failed", "details": [{ "field": "endDate", "message": "Required" }] } }
```

| Code | When |
|---|---|
| 400 | A date is missing or not `YYYY-MM-DD`, or unknown `lang` |
| 401 / 403 | Not logged in, no `report` permission, or a branch user asking for another branch |
| 404 | Branch not found |
