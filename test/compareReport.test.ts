import test from "node:test";
import assert from "node:assert/strict";
import {
    buildDay, readDay, change, orderProductSavings,
    type CompareItem, type CompareOffer, type CompareOrder,
} from "../src/helpers/compareReport.helper";

const order = (id: string, extra: Partial<CompareOrder> = {}): CompareOrder => ({
    id, userId: "u1", totalAmount: "100.00", refunded: "0.00",
    offerId: null, isBundle: false, ...extra,
});
const item = (orderId: string, foodId: string, quantity: number, basePrice: string, totalPrice: string): CompareItem =>
    ({ orderId, foodId, quantity, refundedQuantity: 0, basePrice, variationsPrice: "0.00", totalPrice });

// 90.00 offer of two foods -> checkout writes 45.00 per line, per offer bought
const offer: CompareOffer = { id: "o1", name: "Duo", nameAr: null, price: "90.00", foods: [{ foodId: "burger", quantity: 1 }, { foodId: "cola", quantity: 2 }] };

test("a day is the whole Cairo day and knows its weekday", () => {
    const day = readDay("2026-12-19");
    assert.equal(day.weekday, "saturday");
    assert.deepEqual([day.start.toISOString(), day.end.toISOString()], ["2026-12-18T22:00:00.000Z", "2026-12-19T21:59:59.999Z"]);
});

test("customers, averages and offer figures", () => {
    const result = buildDay({
        orders: [
            order("a", { offerId: "o1", isBundle: true, totalAmount: "200.00" }),
            order("b", { userId: "u2" }),
            order("c", { userId: null, totalAmount: "60.00", refunded: "10.00" }),
        ],
        items: [
            item("a", "burger", 2, "45.00", "90.00"),
            item("a", "cola", 4, "45.00", "90.00"),
            item("b", "burger", 1, "100.00", "100.00"),
        ],
        offers: [offer],
        newUserIds: new Set(["u1"]),
    });

    assert.equal(result.summary.newUsers, 1);
    assert.equal(result.summary.orders, 3);
    assert.equal(result.summary.guestOrders, 1);
    assert.equal(result.summary.grossRevenue, "350.00");
    assert.equal(result.summary.averageOrderGross, "116.67");
    assert.equal(result.summary.averageNewUserGross, "200.00");
    assert.equal(result.summary.offerUnits, 2);
    assert.equal(result.summary.offerRevenue, "180.00");
    assert.equal(result.summary.offerRevenueShare, 51.43);
});

test("food filter keeps only orders with that food", () => {
    const result = buildDay({
        orders: [order("a"), order("b")],
        items: [item("a", "burger", 1, "100.00", "100.00"), item("b", "cola", 1, "100.00", "100.00")],
        foodIds: ["cola"],
    });
    assert.equal(result.summary.orders, 1);
    assert.deepEqual([...result.items.keys()], ["cola"]);
});

test("offer order whose offer is gone is counted apart", () => {
    const result = buildDay({ orders: [order("a", { isBundle: true })], items: [item("a", "burger", 1, "45.00", "45.00")] });
    assert.equal(result.unattributedOfferOrders, 1);
    assert.equal(result.summary.offerRevenue, "0.00");
});

test("a food sold at its offer price is an offer sale", () => {
    const result = buildDay({
        orders: [order("a"), order("b")],
        items: [item("a", "burger", 2, "80.00", "160.00"), item("b", "burger", 1, "100.00", "100.00")],
        foodDeals: [{ foodId: "burger", price: "100.00", offerPrice: "80.00", discount: null }],
    });
    assert.equal(result.summary.offerOrders, 1);
    assert.equal(result.summary.offerUnits, 2);
    assert.equal(result.summary.offerRevenue, "160.00");
    assert.deepEqual(result.foodOffers.get("burger"), { units: 2, cents: 16000 });
});

// Checkout takes a restaurant discount off the line price and leaves orders.discountAmount at 0
test("a sale with a restaurant discount is counted with the money taken off", () => {
    const discount = { groupId: "g1", discountId: "d1", type: "fixed" as const, value: 60, max: 0, start: null, end: null };
    const result = buildDay({
        orders: [order("a", { discountId: "g1", discountSource: "restaurant_discount", discountAmount: "0.00", totalAmount: "365.00" })],
        items: [item("a", "meal", 2, "165.00", "330.00")],
        foodDeals: [{ foodId: "meal", price: "225.00", offerPrice: null, discount }],
    });
    assert.equal(result.summary.offerOrders, 1);
    assert.equal(result.summary.offerUnits, 2);
    assert.equal(result.summary.offerRevenue, "330.00");
    assert.equal(result.summary.totalDiscount, "120.00");
    assert.deepEqual(result.discounts.get("meal"), { units: 2, cents: 33000 });
});

test("order details: the discount taken off the items", () => {
    const discount = { groupId: "g1", discountId: "d1", type: "fixed" as const, value: 60, max: 0, start: null, end: null };
    const cents = orderProductSavings(order("a", { discountId: "g1" }), [item("a", "meal", 2, "165.00", "330.00")], [],
        [{ foodId: "meal", price: "225.00", offerPrice: null, discount }]);
    assert.equal(cents, 12000);
});

test("change from zero has no percent", () => {
    assert.deepEqual(change(5, 0), { difference: 5, percent: null });
    assert.deepEqual(change(50, 100), { difference: -50, percent: -50 });
});
