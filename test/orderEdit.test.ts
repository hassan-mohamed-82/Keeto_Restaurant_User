// Pure rules of the admin order edit (no DB). Run: npx tsx test/orderEdit.test.ts
import assert from "assert";
import {
    applyCoupon, discountWithoutManual, manualDiscountAmount, changeQuantity, firstOrderAmount, orderTotal, priceLine, resolveDeliveryFee, sameIds, type StoredLine,
} from "../src/helpers/orderEdit.rules";

const line: StoredLine = {
    quantity: 2, basePrice: "48.00", variationsPrice: "5.00", addonsPrice: "2.00", totalPrice: "110.00",
    variations: [], addons: [], orderedWeight: null, finalWeight: null,
};
assert.strictEqual(changeQuantity(line, 3).totalPrice, 165);
assert.strictEqual(changeQuantity({ ...line, totalPrice: "109.99" }, 2).totalPrice, 109.99, "same quantity keeps the saved total");
console.log("✓ ordered lines keep their saved price");

assert.strictEqual(priceLine({ base: 45, weight: null, quantity: 2, variations: [{ price: "15.00" }], addons: [{ price: "5" }] }).totalPrice, 130);
assert.strictEqual(priceLine({ base: 200, weight: 0.3, quantity: 2, variations: [], addons: [] }).totalPrice, 120);
console.log("✓ new unit and weighted lines");

assert.ok(sameIds(["a", "b", "b"], ["b", "a", "b"]));
assert.ok(!sameIds(["a", "b", "b"], ["a", "a", "b"]));
console.log("✓ option comparison");

const coupon = { discountType: "percentage", discountValue: "10", maxDiscount: "8", minOrderAmount: "60", foodIds: null };
const items = [{ foodId: "x", totalPrice: 70 }, { foodId: "y", totalPrice: 30 }];
assert.strictEqual(applyCoupon(coupon, items, 100).amount, 8, "capped");
assert.ok(applyCoupon(coupon, items, 59.99).error, "below the minimum");
assert.strictEqual(applyCoupon({ ...coupon, foodIds: ["y"] }, items, 100).amount, 3, "eligible products only");
assert.ok(applyCoupon({ ...coupon, foodIds: ["z"] }, items, 100).error, "no eligible product left");
assert.strictEqual(applyCoupon({ ...coupon, discountType: "fixed_amount", discountValue: "500" }, items, 100).amount, 100, "never above the items");
assert.strictEqual(applyCoupon({ ...coupon, discountType: "free_delivery" }, items, 100).freeDelivery, true);
console.log("✓ coupon");

assert.strictEqual(firstOrderAmount({ discountType: "percentage", discountValue: "50", maxDiscountAmount: "60" }, 250), 60);
console.log("✓ first-order discount");

assert.strictEqual(manualDiscountAmount({ type: "percentage", value: 10 }, 90), 9);
assert.strictEqual(manualDiscountAmount({ type: "fixed_amount", value: 25 }, 90), 25);
assert.strictEqual(manualDiscountAmount({ type: "fixed_amount", value: 25 }, 20), 20, "never above the items");
// Every percentage and price: the other discounts can be read back from the total, within the rounding
for (const rest of [0, 5.37, 40]) for (const subtotal of [41.99, 100, 333.33]) for (let value = 1; value < 100; value++) {
    const d = { type: "percentage" as const, value };
    const read = discountWithoutManual(d, manualDiscountAmount(d, subtotal - rest) + rest, subtotal);
    if (read === null) continue;
    assert.ok(Math.abs(read - rest) * (1 - value / 100) < 0.012, `${rest} of ${subtotal} with ${value}%: ${read}`);
}
assert.strictEqual(discountWithoutManual({ type: "fixed_amount", value: 20 }, 30.6, 106), 10.6);
assert.strictEqual(discountWithoutManual({ type: "percentage", value: 100 }, 106, 106), null);
console.log("✓ manual discount");

const fee = {
    currentFee: 20, fullFee: 20, hadFreeCoupon: false, hasFreeCoupon: false, oldSubtotal: 100, newSubtotal: 160, offerMinimum: null,
};
assert.strictEqual(resolveDeliveryFee(fee), 20);
assert.strictEqual(resolveDeliveryFee({ ...fee, offerMinimum: 150 }), 0, "offer reached");
assert.strictEqual(resolveDeliveryFee({ ...fee, currentFee: 0, oldSubtotal: 160, newSubtotal: 100, offerMinimum: 150 }), 20, "offer lost");
assert.strictEqual(resolveDeliveryFee({ ...fee, currentFee: 0, hadFreeCoupon: true }), 20, "free delivery coupon removed");
assert.strictEqual(resolveDeliveryFee({ ...fee, currentFee: 0 }), 0, "free for another reason stays free");
console.log("✓ delivery fee");

assert.strictEqual(orderTotal({ subtotal: 274, deliveryFee: 20, serviceFee: 5, tax: 38.36, discount: 0 }), 337.36);
console.log("✓ total");
