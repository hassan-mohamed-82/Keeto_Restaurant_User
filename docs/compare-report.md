# Compare Report API (تقرير المقارنة)

Compares two periods: customers, average gross, offer revenue and units, and food items.

**Access:** admin token (`Authorization: Bearer <token>`) with `report` → `read` permission.

## 1. Get the report

```
GET /report/compare
```

No body. Everything is sent in the query string. All fields are optional.

| Field | Format | Meaning | Default |
|---|---|---|---|
| `startDate` | `2026-12-30` or `2026-12-30T10:00` | Current period start (Cairo time) | `endDate`, or today |
| `endDate` | same | Current period end | `startDate`, or today |
| `compareStartDate` | same | Compared period start | Same length, right before the current period |
| `compareEndDate` | same | Compared period end | as above |
| `branchId` | id | One branch only | All branches (a branch user always gets their own) |
| `foodIds` | `id1,id2` | Only orders containing these foods | All foods |
| `groupBy` | `day` or `weekday` | How `breakdown` is grouped | `day` |

A period can be 366 days at most.

**Examples**

```
/report/compare?startDate=2026-12-30&endDate=2026-12-31
/report/compare?startDate=2026-12-01&endDate=2026-12-31&compareStartDate=2025-12-01&compareEndDate=2025-12-31
/report/compare?startDate=2026-12-01&endDate=2026-12-31&groupBy=weekday&foodIds=ID1,ID2
```

## 2. Response

Sample data for `startDate=2026-12-30&endDate=2026-12-31`. Lists are shortened.

```json
{
  "success": true,
  "data": {
    "message": "Compare report fetched successfully",
    "data": {
      "restaurant": { "id": "restaurant-id", "name": "My Restaurant" },
      "branch": null,
      "filters": { "groupBy": "day", "foodIds": [] },

      "current": {
        "period": { "startDate": "2026-12-30", "endDate": "2026-12-31", "days": 2 },
        "summary": {
          "users": 2,
          "orders": 2,
          "guestOrders": 0,
          "grossRevenue": "350.00",
          "averageOrderGross": "175.00",
          "averageUserGross": "175.00",
          "averageDailyGross": "175.00",
          "offerOrders": 1,
          "offerUnits": 2,
          "offerRevenue": "180.00",
          "offerRevenueShare": 51.43
        },
        "breakdown": [
          { "key": "2026-12-30", "users": 1, "orders": 1, "grossRevenue": "200.00", "offerUnits": 2, "offerRevenue": "180.00", "offerRevenueShare": 90 }
        ]
      },

      "previous": {
        "period": { "startDate": "2026-12-28", "endDate": "2026-12-29", "days": 2 },
        "summary": { "users": 2, "orders": 2, "grossRevenue": "230.00", "offerUnits": 1, "offerRevenue": "90.00", "offerRevenueShare": 39.13 },
        "breakdown": []
      },

      "changes": {
        "grossRevenue": { "difference": 120, "percent": 52.17 },
        "offerUnits": { "difference": 1, "percent": 100 },
        "offerRevenueShare": { "difference": 12.3, "percent": 31.43 }
      },

      "items": [
        {
          "foodId": "f1",
          "name": "Burger",
          "nameAr": "برجر",
          "current": { "quantity": 2, "revenue": "180.00" },
          "previous": { "quantity": 1, "revenue": "90.00" },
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
          "current": { "units": 2, "revenue": "180.00" },
          "previous": { "units": 1, "revenue": "90.00" },
          "change": {
            "units": { "difference": 1, "percent": 100 },
            "revenue": { "difference": 90, "percent": 100 }
          }
        }
      ],

      "unattributedOfferOrders": { "current": 0, "previous": 0 }
    }
  }
}
```

In the real response, every `breakdown` row and `previous.summary` have all the `summary` fields, and `changes` has one entry for each of them.

## 3. Fields

| Field | Arabic | Meaning |
|---|---|---|
| `users` | عدد العملاء | Customers with an account who ordered |
| `orders` | عدد الطلبات | All counted orders |
| `guestOrders` | طلبات بدون حساب | Orders without an account |
| `grossRevenue` | الإيرادات العامة | Paid total, with delivery and tax, minus POS refunds |
| `averageOrderGross` | متوسط إيراد الطلب | `grossRevenue` / `orders` |
| `averageUserGross` | متوسط إيراد العميل | Revenue of account orders / `users` |
| `averageDailyGross` | متوسط الإيراد اليومي | `grossRevenue` / days |
| `offerOrders` | طلبات بها عروض | Orders that contain an offer |
| `offerUnits` | وحدات العروض | Number of offers sold |
| `offerRevenue` | إيرادات العروض | Value of offer lines, before coupons and order discounts |
| `offerRevenueShare` | نسبة إيرادات العروض | `offerRevenue` / `grossRevenue` × 100 |

- Money is a string (`"350.00"`). Counts and percentages are numbers.
- `changes.percent` is `null` when the compared value is 0.
- `breakdown.key` is a date, or a day name (`friday`) with `groupBy=weekday`.
- `unattributedOfferOrders`: offer orders whose offer could not be identified (deleted or edited). Their offer revenue is not counted.
- Cancelled, refunded, failed and unpaid Visa orders are not counted.

## 4. Excel export

```
GET /report/compare/export?startDate=2026-12-01&endDate=2026-12-31&lang=ar
```

Same query fields, plus `lang` = `ar` (default) or `en`.

**Response:** an `.xlsx` file (not JSON) named `compare-report_<start>_<end>.xlsx`, with 4 sheets: الملخص, اليومي, الأصناف, العروض.

## 5. Errors

```json
{ "success": false, "error": { "code": 400, "message": "startDate must be before endDate" } }
```

| Code | When |
|---|---|
| 400 | Wrong date format, start after end, period over 366 days, unknown `groupBy` or `lang` |
| 401 / 403 | Not logged in, no `report` permission, or a branch user asking for another branch |
| 404 | Branch not found |
