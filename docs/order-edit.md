# Edit a customer's order (restaurant admin)

| Method | Path | What it does |
| --- | --- | --- |
| POST | `/api/restaurant/order/:orderId/edit/preview` | Validates the edit and returns the new bill. Saves nothing. |
| PUT | `/api/restaurant/order/:orderId/edit` | Validates again and saves in one transaction. |

Permission: `order` / `update` (saved on the role as `edit`). Changing the order status (`PUT /api/admin/order/:orderId`) is separate and needs `order` / `status`. An admin of one branch can only edit that branch's orders.
The restaurant setting `canEditOrder` must be on (it is **off** by default).

## Flow

1. Open the order and let the admin change the items.
2. Send the full new list to `preview` and show `before`, `after` and `payment`.
3. Send the same body to `edit` with `expectedTotal` = `after.totalAmount`.

## Body

```json
{
  "items": [
    { "orderItemId": "uuid", "quantity": 3 },
    { "foodId": "uuid", "quantity": 1, "variations": [{ "variationId": "uuid", "optionId": "uuid" }], "addons": [{ "addonId": "uuid" }], "note": "no onion" },
    { "foodId": "uuid", "quantity": 1, "weight": 0.5 }
  ],
  "note": "order note",
  "discount": { "type": "percentage", "value": 10 },
  "removeCoupon": false,
  "expectedTotal": 337.36
}
```

- `items` is the **whole order after the edit**. An ordered line that is not sent is removed.
- `orderItemId` = a line already on the order. Without it, the line is new and needs `foodId`.
- On an ordered line, leave out `variations`, `addons`, `weight` or `note` to keep them.
- At least one item must stay. To empty an order, cancel it.

## Manual discount

- `type` is `percentage` (up to 100) or `fixed_amount`.
- Not sent = the discount already on the order stays. `null` = remove it.
- To give a discount only, send the items as they are.
- It is taken from the items' price after the other discounts, not from delivery, service or tax.
- A percentage is calculated again whenever the items change.
- It is saved on the order: `discount_source` = `manual`, with `discount_type`, `discount_value` and the amount inside `discount_amount`.
- With a coupon or first-order discount, those stay known by `coupon_id` / `first_order_discount_id`, and `discount_amount` is the sum.
- Filter orders with `discountSource=manual`.

## Prices and validation

- An ordered line keeps the price saved on the order, also when its quantity changes.
- A new line, or one whose options, addons or weight changed, uses today's price and the customer cart's rules:
  product active and in stock, available in the branch, category open in the branch, required options and limits,
  allowed addons, weight rules, price overrides and product discounts.
- Raising a quantity needs the product to be available. Lowering it doesn't.
- An item the customer approved after weighing can only be kept or removed.
- Coupon, first-order discount, free delivery, taxes and commission are calculated again. The service fee stays.

## Payment

| Paid by | What happens |
| --- | --- |
| Cash | The new total is collected on delivery. |
| Wallet | The difference is charged or refunded right away. |
| Visa / online | The order can't be edited at all. |

## Response

`data.data` holds `before`, `after`, `manualDiscount`, `payment { type, difference, action }`, `items` and `removedItemIds`.
`action` is `none`, `collect_new_total`, `charge_wallet` or `refund_wallet`.

After a save, the socket event `order:edited` goes out and the customer and driver get a push notification.

## Errors

`error.details.reason`:

| Status | Reason | Meaning |
| --- | --- | --- |
| 409 | `ORDER_NOT_EDITABLE` | Only pending and accepted orders can be edited |
| 409 | `POS_ORDER`, `POINTS_ORDER`, `BUNDLE_ORDER`, `PAYMENT_PENDING` | This kind of order can't be edited |
| 409 | `ONLINE_PAID_ORDER` | Paid by visa / online |
| 409 | `WEIGHED_ITEM_LOCKED` | The item was approved after weighing |
| 409 | `TOTAL_CHANGED` | The total is not `expectedTotal`: preview again |
| 409 | `ORDER_CHANGED` | Someone changed the order meanwhile: reload it |
| 409 | `DISCOUNT_DELETED`, `WALLET_NOT_FOUND` | Data needed for the new price is missing |
| 422 | `INVALID_ITEMS` | `details.items` lists every wrong line: `index`, `orderItemId`, `foodId`, `message` |
| 422 | `COUPON_NOT_APPLICABLE` | Send `removeCoupon: true` to continue without the coupon |
| 422 | `DISCOUNT_TOO_HIGH` | The fixed discount is above `details.maxDiscount` |
| 422 | `INSUFFICIENT_WALLET_BALANCE` | The customer's wallet doesn't cover the difference |

Also: 400 for a wrong body, no changes, or editing turned off; 403 for another branch; 404 for an order of another restaurant.
