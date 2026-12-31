import { Request, Response } from "express";
import { and, eq, gte, inArray, lte, notInArray, sql } from "drizzle-orm";
import { db } from "../../models/connection";
import { branches, food, offerFoods, offers, orderItems, orderRefunds, orders, restaurants } from "../../models/schema";
import { ForbiddenError, UnauthorizedError } from "../../Errors";
import { NotFound } from "../../Errors/NotFound";
import { SuccessResponse } from "../../utils/response";
import { excludeUnpaidVisaOrders } from "../../helpers/order.helper";
import { fromCents, toCents } from "../../helpers/money.helper";
import {
    buildPeriod, change, compareSummaries, previousPeriod, readPeriod,
    type CompareItem, type CompareOffer, type CompareOrder, type GroupBy, type Period,
} from "../../helpers/compareReport.helper";
import { buildCompareReportWorkbook } from "../../services/compareReportExcel.service";
import type { CompareReportQuery } from "../../validation/admin/report";

const BATCH = 500;

const inBatches = async <T>(ids: string[], load: (batch: string[]) => Promise<T[]>) => {
    const rows: T[] = [];
    for (let i = 0; i < ids.length; i += BATCH) rows.push(...(await load(ids.slice(i, i + BATCH))));
    return rows;
};

const loadScope = async (req: Request, requested?: string) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new UnauthorizedError("Unauthorized");

    // مستخدم مربوط بفرع يشوف فرعه فقط. الـ owner يشوف كل الفروع
    const own = req.user?.type === "owner" ? undefined : req.user?.branchId || undefined;
    if (own && requested && requested !== own) throw new ForbiddenError("You can only access resources in your branch");
    const branchId = own ?? (requested || undefined);

    const [restaurant] = await db.select({ id: restaurants.id, name: restaurants.name }).from(restaurants)
        .where(eq(restaurants.id, restaurantId)).limit(1);
    if (!restaurant) throw new NotFound("Restaurant not found");

    let branch: { id: string; name: string } | null = null;
    if (branchId) {
        [branch] = await db.select({ id: branches.id, name: branches.name }).from(branches)
            .where(and(eq(branches.id, branchId), eq(branches.restaurantId, restaurantId))).limit(1);
        if (!branch) throw new NotFound("Branch not found");
    }
    return { restaurant, branch };
};

const loadSales = async (restaurantId: string, branchId: string | undefined, period: Period) => {
    const rows = await db.select({
        id: orders.id, userId: orders.userId, totalAmount: orders.totalAmount, createdAt: orders.createdAt,
        offerId: orders.offerId, isBundle: orders.isBundle,
    }).from(orders).where(and(
        eq(orders.restaurantId, restaurantId),
        branchId ? eq(orders.branchId, branchId) : undefined,
        excludeUnpaidVisaOrders(),
        notInArray(orders.status, ["cancelled", "refund", "failed"]),
        gte(orders.createdAt, period.start),
        lte(orders.createdAt, period.end),
    ));
    const ids = rows.map((r) => r.id);

    const [items, refunds] = await Promise.all([
        inBatches<CompareItem>(ids, (batch) => db.select({
            orderId: orderItems.orderId, foodId: orderItems.foodId, quantity: orderItems.quantity,
            refundedQuantity: orderItems.refundedQuantity, basePrice: orderItems.basePrice,
            variationsPrice: orderItems.variationsPrice, totalPrice: orderItems.totalPrice,
        }).from(orderItems).where(inArray(orderItems.orderId, batch))),
        // Partial POS refunds. Fully refunded orders are already left out by their status
        inBatches(ids, (batch) => db.select({ orderId: orderRefunds.orderId, amount: sql<string>`SUM(${orderRefunds.amount})` })
            .from(orderRefunds).where(inArray(orderRefunds.orderId, batch)).groupBy(orderRefunds.orderId)),
    ]);
    const refunded = new Map(refunds.map((r) => [r.orderId, r.amount]));

    const sales: CompareOrder[] = rows.map((r) => ({
        ...r, createdAt: r.createdAt!, isBundle: Boolean(r.isBundle), refunded: fromCents(toCents(refunded.get(r.id) ?? "0")),
    }));
    return { orders: sales, items };
};

const loadOffers = async (restaurantId: string): Promise<CompareOffer[]> => {
    const rows = await db.select({
        id: offers.id, name: offers.name, nameAr: offers.nameAr, price: offers.price,
        foodId: offerFoods.foodId, quantity: offerFoods.quantity,
    }).from(offers)
        .innerJoin(offerFoods, eq(offerFoods.offerId, offers.id))
        .where(eq(offers.restaurantId, restaurantId));

    const byId = new Map<string, CompareOffer>();
    for (const { foodId, quantity, ...offer } of rows) {
        if (!byId.has(offer.id)) byId.set(offer.id, { ...offer, foods: [] });
        byId.get(offer.id)!.foods.push({ foodId, quantity });
    }
    return [...byId.values()];
};

const buildReport = async (req: Request) => {
    const query = req.query as unknown as CompareReportQuery;
    const scope = await loadScope(req, query.branchId);
    const groupBy: GroupBy = query.groupBy ?? "day";
    const foodIds = [...new Set((query.foodIds ?? "").split(",").map((id) => id.trim()).filter(Boolean))];

    const currentPeriod = readPeriod(query.startDate, query.endDate, ["startDate", "endDate"]);
    const comparePeriod = query.compareStartDate || query.compareEndDate
        ? readPeriod(query.compareStartDate, query.compareEndDate, ["compareStartDate", "compareEndDate"])
        : previousPeriod(currentPeriod);

    const [offerList, currentSales, previousSales] = await Promise.all([
        loadOffers(scope.restaurant.id),
        loadSales(scope.restaurant.id, scope.branch?.id, currentPeriod),
        loadSales(scope.restaurant.id, scope.branch?.id, comparePeriod),
    ]);
    const current = buildPeriod(currentPeriod, currentSales.orders, currentSales.items, offerList, groupBy, foodIds);
    const previous = buildPeriod(comparePeriod, previousSales.orders, previousSales.items, offerList, groupBy, foodIds);

    // Selected foods stay in the list even when they sold nothing
    const itemIds = [...new Set([...foodIds, ...current.items.keys(), ...previous.items.keys()])];
    const names = await inBatches(itemIds, (batch) => db.select({ id: food.id, name: food.name, nameAr: food.nameAr })
        .from(food).where(and(eq(food.restaurantid, scope.restaurant.id), inArray(food.id, batch))));
    const foodById = new Map(names.map((f) => [f.id, f]));

    const items = itemIds.filter((id) => foodById.has(id)).map((id) => {
        const now = current.items.get(id) ?? { quantity: 0, cents: 0 };
        const before = previous.items.get(id) ?? { quantity: 0, cents: 0 };
        return {
            foodId: id, name: foodById.get(id)!.name, nameAr: foodById.get(id)!.nameAr,
            current: { quantity: now.quantity, revenue: fromCents(now.cents) },
            previous: { quantity: before.quantity, revenue: fromCents(before.cents) },
            change: { quantity: change(now.quantity, before.quantity), revenue: change(now.cents / 100, before.cents / 100) },
        };
    }).sort((a, b) => Number(b.current.revenue) - Number(a.current.revenue));

    const offerById = new Map(offerList.map((o) => [o.id, o]));
    const offerRows = [...new Set([...current.offers.keys(), ...previous.offers.keys()])].map((id) => {
        const now = current.offers.get(id) ?? { units: 0, cents: 0 };
        const before = previous.offers.get(id) ?? { units: 0, cents: 0 };
        return {
            offerId: id, name: offerById.get(id)!.name, nameAr: offerById.get(id)!.nameAr,
            current: { units: now.units, revenue: fromCents(now.cents) },
            previous: { units: before.units, revenue: fromCents(before.cents) },
            change: { units: change(now.units, before.units), revenue: change(now.cents / 100, before.cents / 100) },
        };
    }).sort((a, b) => Number(b.current.revenue) - Number(a.current.revenue));

    const period = (p: Period) => ({ startDate: p.startDate, endDate: p.endDate, days: p.days });
    return {
        restaurant: scope.restaurant,
        branch: scope.branch,
        filters: { groupBy, foodIds },
        current: { period: period(currentPeriod), summary: current.summary, breakdown: current.breakdown },
        previous: { period: period(comparePeriod), summary: previous.summary, breakdown: previous.breakdown },
        changes: compareSummaries(current.summary, previous.summary),
        items,
        offers: offerRows,
        unattributedOfferOrders: {
            current: current.unattributedOfferOrders,
            previous: previous.unattributedOfferOrders,
        },
    };
};

export type CompareReport = Awaited<ReturnType<typeof buildReport>>;

// ==========================================
// GET /report/compare
// ==========================================
export const getCompareReport = async (req: Request, res: Response) =>
    SuccessResponse(res, { message: "Compare report fetched successfully", data: await buildReport(req) });

// ==========================================
// GET /report/compare/export  (Excel)
// ==========================================
export const exportCompareReport = async (req: Request, res: Response) => {
    const report = await buildReport(req);
    const file = await buildCompareReportWorkbook(report, (req.query as unknown as CompareReportQuery).lang ?? "ar");
    const name = `compare-report_${report.current.period.startDate}_${report.current.period.endDate}`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${name}.xlsx"`);
    res.send(file);
};
