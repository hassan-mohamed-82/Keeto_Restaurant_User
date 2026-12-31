import test from "node:test";
import assert from "node:assert/strict";
import {
    buildPeriod, previousPeriod, readPeriod, change,
    type CompareItem, type CompareOffer, type CompareOrder,
} from "../src/helpers/compareReport.helper";

const period = readPeriod("2026-12-10", "2026-12-12", ["startDate", "endDate"]);

const order = (id: string, extra: Partial<CompareOrder> = {}): CompareOrder => ({
    id, userId: "u1", totalAmount: "100.00", refunded: "0.00", createdAt: new Date("2026-12-10T10:00:00Z"),
    offerId: null, isBundle: false, ...extra,
});
const item = (orderId: string, foodId: string, quantity: number, basePrice: string, totalPrice: string): CompareItem =>
    ({ orderId, foodId, quantity, refundedQuantity: 0, basePrice, variationsPrice: "0.00", totalPrice });

// 90.00 offer of two foods -> checkout writes 45.00 per line, per offer bought
const offer: CompareOffer = { id: "o1", name: "Duo", nameAr: null, price: "90.00", foods: [{ foodId: "burger", quantity: 1 }, { foodId: "cola", quantity: 2 }] };

test("previous period has the same length and ends the day before", () => {
    const before = previousPeriod(period);
    assert.deepEqual([before.startDate, before.endDate, before.days], ["2026-12-07", "2026-12-09", 3]);
});

test("customers, averages and offer figures", () => {
    const result = buildPeriod(period, [
        order("a", { offerId: "o1", isBundle: true, totalAmount: "200.00" }),
        order("b"),
        order("c", { userId: null, totalAmount: "60.00", refunded: "10.00" }),
    ], [
        item("a", "burger", 2, "45.00", "90.00"),
        item("a", "cola", 4, "45.00", "90.00"),
        item("b", "burger", 1, "100.00", "100.00"),
    ], [offer], "day");

    assert.equal(result.summary.users, 1);
    assert.equal(result.summary.orders, 3);
    assert.equal(result.summary.guestOrders, 1);
    assert.equal(result.summary.grossRevenue, "350.00");
    assert.equal(result.summary.averageOrderGross, "116.67");
    assert.equal(result.summary.averageUserGross, "300.00");
    assert.equal(result.summary.offerUnits, 2);
    assert.equal(result.summary.offerRevenue, "180.00");
    assert.equal(result.summary.offerRevenueShare, 51.43);
    assert.equal(result.breakdown.length, 3);
    assert.equal(result.breakdown[1].orders, 0);
});

test("food filter keeps only orders with that food", () => {
    const result = buildPeriod(period, [order("a"), order("b")],
        [item("a", "burger", 1, "100.00", "100.00"), item("b", "cola", 1, "100.00", "100.00")], [], "weekday", ["cola"]);
    assert.equal(result.summary.orders, 1);
    assert.deepEqual([...result.items.keys()], ["cola"]);
});

test("offer order whose offer is gone is counted apart", () => {
    const result = buildPeriod(period, [order("a", { isBundle: true })], [item("a", "burger", 1, "45.00", "45.00")], [], "day");
    assert.equal(result.unattributedOfferOrders, 1);
    assert.equal(result.summary.offerRevenue, "0.00");
});

test("change from zero has no percent", () => {
    assert.deepEqual(change(5, 0), { difference: 5, percent: null });
    assert.deepEqual(change(50, 100), { difference: -50, percent: -50 });
});
