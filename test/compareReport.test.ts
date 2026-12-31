import test from "node:test";
import assert from "node:assert/strict";
import {
    buildDay, readDay, change,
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
    const result = buildDay([
        order("a", { offerId: "o1", isBundle: true, totalAmount: "200.00" }),
        order("b"),
        order("c", { userId: null, totalAmount: "60.00", refunded: "10.00" }),
    ], [
        item("a", "burger", 2, "45.00", "90.00"),
        item("a", "cola", 4, "45.00", "90.00"),
        item("b", "burger", 1, "100.00", "100.00"),
    ], [offer]);

    assert.equal(result.summary.users, 1);
    assert.equal(result.summary.orders, 3);
    assert.equal(result.summary.guestOrders, 1);
    assert.equal(result.summary.grossRevenue, "350.00");
    assert.equal(result.summary.averageOrderGross, "116.67");
    assert.equal(result.summary.averageUserGross, "300.00");
    assert.equal(result.summary.offerUnits, 2);
    assert.equal(result.summary.offerRevenue, "180.00");
    assert.equal(result.summary.offerRevenueShare, 51.43);
});

test("food filter keeps only orders with that food", () => {
    const result = buildDay([order("a"), order("b")],
        [item("a", "burger", 1, "100.00", "100.00"), item("b", "cola", 1, "100.00", "100.00")], [], ["cola"]);
    assert.equal(result.summary.orders, 1);
    assert.deepEqual([...result.items.keys()], ["cola"]);
});

test("offer order whose offer is gone is counted apart", () => {
    const result = buildDay([order("a", { isBundle: true })], [item("a", "burger", 1, "45.00", "45.00")], []);
    assert.equal(result.unattributedOfferOrders, 1);
    assert.equal(result.summary.offerRevenue, "0.00");
});

test("change from zero has no percent", () => {
    assert.deepEqual(change(5, 0), { difference: 5, percent: null });
    assert.deepEqual(change(50, 100), { difference: -50, percent: -50 });
});
