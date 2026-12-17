/**
 * Pure calculations of the points report (no database access).
 *
 * Money is an estimate based on the CURRENT menu price: the price at the moment
 * of redemption is not stored (redeemed orders are saved with a total of 0).
 */

const money = (value: number): string => (Math.round((value + Number.EPSILON) * 100) / 100).toFixed(2);
const percent = (part: number, whole: number): number | null =>
    whole > 0 ? Math.round((part / whole) * 10000) / 100 : null;

export interface PricedProduct {
    price: string | null;
    pointsRequired: number | null;
    /** Can a customer redeem it right now? */
    isRedeemable: boolean;
}

/** What one point is worth when spent on this product. null if it has no points price. */
export const productPointValue = (price: string | null, pointsRequired: number | null): number | null =>
    pointsRequired && pointsRequired > 0 ? Number(price ?? 0) / pointsRequired : null;

/** Average value of one point over the products that can be redeemed now. */
export const averagePointValue = (products: PricedProduct[]): number | null => {
    let price = 0;
    let points = 0;
    for (const p of products) {
        if (!p.isRedeemable || !p.pointsRequired || p.pointsRequired <= 0) continue;
        price += Number(p.price ?? 0);
        points += p.pointsRequired;
    }
    return points > 0 ? price / points : null;
};

export const formatPointValue = (value: number | null): string | null => (value === null ? null : value.toFixed(4));

/** Estimated cost of a number of points. null when no product gives the points a value. */
export const pointsCost = (points: number, pointValue: number | null): string | null =>
    pointValue === null ? null : money(points * pointValue);

export interface PointsTotals {
    earned: number;
    redeemed: number;
    adjusted: number;
    redemptions: number;
    voidedRedemptions: number;
    voidedPoints: number;
    unpricedRedemptions: number;
    redeemedCost: number;
    earningCustomers: number;
    redeemingCustomers: number;
    earningOrders: number;
    earningOrdersRevenue: number;
}

export interface PointsBalances { customers: number; points: number }

/**
 * Builds the "summary" part of the points report.
 * "In the period" = inside the startDate/endDate (and branch) filter; all time when there is no filter.
 * balances is null when the report is limited to one branch: they belong to the whole restaurant.
 */
export const buildPointsSummary = (totals: PointsTotals, balances: PointsBalances | null, pointValue: number | null) => ({
    // حركة النقاط
    points: {
        // Points customers got from delivered orders in the period
        earned: totals.earned,
        // Points customers spent on free meals in the period (includes redemptions cancelled later)
        redeemed: totals.redeemed,
        // Manual changes by the admin in the period: positive = added, negative = removed
        adjusted: totals.adjusted,
        // How much the customers' points grew or shrank in the period: earned - redeemed + adjusted
        netChange: totals.earned - totals.redeemed + totals.adjusted,
        // Redeemed points as a % of earned points. null when nothing was earned
        redemptionRate: percent(totals.redeemed, totals.earned),
        // All points customers hold right now (ignores the dates). null in a branch report
        outstandingBalance: balances?.points ?? null,
    },
    // تكلفة النقاط على المطعم (تقديرية بأسعار المنيو الحالية)
    cost: {
        // Average money value of one point: total price / total points needed, over the redeemable products.
        // null when there are no redeemable products
        averagePointValue: formatPointValue(pointValue),
        // Menu price of the meals given for free in the period. Cancelled redemptions are not counted
        redeemedCost: money(totals.redeemedCost),
        // What it would cost if all customers redeemed their points now: outstandingBalance * averagePointValue.
        // null in a branch report or when there are no redeemable products
        outstandingCost: balances ? pointsCost(balances.points, pointValue) : null,
        // Total amount of the orders that earned points in the period (each order counted once)
        earningOrdersRevenue: money(totals.earningOrdersRevenue),
        // redeemedCost as a % of earningOrdersRevenue. null when there is no revenue
        costToRevenueRate: percent(totals.redeemedCost, totals.earningOrdersRevenue),
    },
    // عدد العملاء (كل عميل يُحسب مرة واحدة)
    customers: {
        // Customers who have more than 0 points right now (ignores the dates). null in a branch report
        withBalance: balances?.customers ?? null,
        // Customers who earned points in the period
        earned: totals.earningCustomers,
        // Customers who redeemed points in the period
        redeemed: totals.redeemingCustomers,
    },
    // عدد الطلبات
    orders: {
        // Orders that gave points to customers in the period
        earningOrders: totals.earningOrders,
        // All redemptions in the period (includes the voided and unpriced ones below)
        redemptions: totals.redemptions,
        // Redeemed orders that were cancelled after the points were deducted. Not counted in redeemedCost
        voidedRedemptions: totals.voidedRedemptions,
        // Points deducted for those cancelled orders (the points were not returned to the customers)
        voidedPoints: totals.voidedPoints,
        // Redemptions with an unknown product (e.g. the order was deleted). Not counted in redeemedCost
        unpricedRedemptions: totals.unpricedRedemptions,
    },
});

export type PointsSummary = ReturnType<typeof buildPointsSummary>;
