import { Request, Response } from "express";
import { and, eq, gte, inArray, lt, lte, notInArray, sql } from "drizzle-orm";
import { db } from "../../models/connection";
import { branches, food, orderItems, orderRefunds, orders, restaurants } from "../../models/schema";
import { ForbiddenError, UnauthorizedError } from "../../Errors";
import { NotFound } from "../../Errors/NotFound";
import { SuccessResponse } from "../../utils/response";
import { excludeUnpaidVisaOrders } from "../../helpers/order.helper";
import { fromCents, toCents } from "../../helpers/money.helper";
import {
    buildDay, change, compareSummaries, readDay,
    type CompareItem, type CompareOrder, type Day, type DayResult,
} from "../../helpers/compareReport.helper";
import { buildCompareReportWorkbook } from "../../services/compareReportExcel.service";
import { loadFoodDeals, loadOffers } from "../../services/foodDeals.service";
import type { CompareReportQuery } from "../../validation/admin/report";

const BATCH = 500;
const DEFAULT_LIMIT = 10;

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

const loadSales = async (restaurantId: string, branchId: string | undefined, day: Day) => {
    const rows = await db.select({
        id: orders.id, userId: orders.userId, totalAmount: orders.totalAmount,
        offerId: orders.offerId, isBundle: orders.isBundle, createdAt: orders.createdAt,
        discountId: orders.discountId, discountSource: orders.discountSource, discountAmount: orders.discountAmount,
    }).from(orders).where(and(
        eq(orders.restaurantId, restaurantId),
        branchId ? eq(orders.branchId, branchId) : undefined,
        excludeUnpaidVisaOrders(),
        notInArray(orders.status, ["cancelled", "refund", "failed"]),
        gte(orders.createdAt, day.start),
        lte(orders.createdAt, day.end),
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
        ...r, isBundle: Boolean(r.isBundle), refunded: fromCents(toCents(refunded.get(r.id) ?? "0")),
    }));
    // New customer: no counted order at the restaurant (any branch) before this day
    const userIds = [...new Set(sales.flatMap((s) => (s.userId ? [s.userId] : [])))];
    const returning = await inBatches(userIds, (batch) => db.selectDistinct({ userId: orders.userId }).from(orders).where(and(
        eq(orders.restaurantId, restaurantId),
        inArray(orders.userId, batch),
        excludeUnpaidVisaOrders(),
        notInArray(orders.status, ["cancelled", "refund", "failed"]),
        lt(orders.createdAt, day.start),
    )));
    const old = new Set(returning.map((r) => r.userId));
    return { orders: sales, items, newUserIds: new Set(userIds.filter((id) => !old.has(id))) };
};

const buildReport = async (req: Request) => {
    const query = req.query as unknown as CompareReportQuery;
    const scope = await loadScope(req, query.branchId);
    const foodIds = [...new Set((query.foodIds ?? "").split(",").map((id) => id.trim()).filter(Boolean))];
    const startDay = readDay(query.startDate);
    const endDay = readDay(query.endDate);

    const [offerList, dealList] = await Promise.all([loadOffers(scope.restaurant.id), loadFoodDeals(scope.restaurant.id)]);
    const load = async (day: Day) => {
        const sales = await loadSales(scope.restaurant.id, scope.branch?.id, day);
        return buildDay({ ...sales, offers: offerList, foodDeals: dealList, foodIds });
    };
    const [start, end] = await Promise.all([load(startDay), load(endDay)]);

    // Selected foods stay in the list even when they sold nothing
    const itemIds = [...new Set([...foodIds, ...start.items.keys(), ...end.items.keys()])];
    const names = await inBatches(itemIds, (batch) => db.select({ id: food.id, name: food.name, nameAr: food.nameAr })
        .from(food).where(and(eq(food.restaurantid, scope.restaurant.id), inArray(food.id, batch))));
    const foodById = new Map(names.map((f) => [f.id, f]));

    const items = itemIds.filter((id) => foodById.has(id)).map((id) => {
        const first = start.items.get(id) ?? { quantity: 0, cents: 0 };
        const second = end.items.get(id) ?? { quantity: 0, cents: 0 };
        return {
            foodId: id, name: foodById.get(id)!.name, nameAr: foodById.get(id)!.nameAr,
            startDate: { quantity: first.quantity, revenue: fromCents(first.cents) },
            endDate: { quantity: second.quantity, revenue: fromCents(second.cents) },
            change: { quantity: change(second.quantity, first.quantity), revenue: change(second.cents / 100, first.cents / 100) },
        };
    }).sort((a, b) => Number(b.endDate.revenue) - Number(a.endDate.revenue));

    // type "bundle": offerId is the offer. type "food" (offer price) and "discount": offerId is the food
    const dealById = new Map(dealList.map((d) => [d.foodId, d]));
    const offerRows = ([
        ["bundle", start.offers, end.offers, new Map(offerList.map((o) => [o.id, o]))],
        ["food", start.foodOffers, end.foodOffers, dealById],
        ["discount", start.discounts, end.discounts, dealById],
    ] as const).flatMap(([type, startSales, endSales, byId]) =>
        [...new Set([...startSales.keys(), ...endSales.keys()])].map((id) => {
            const first = startSales.get(id) ?? { units: 0, cents: 0 };
            const second = endSales.get(id) ?? { units: 0, cents: 0 };
            const info: { name: string; nameAr: string | null } = byId.get(id)!;
            return {
                offerId: id, type, name: info.name, nameAr: info.nameAr,
                startDate: { units: first.units, revenue: fromCents(first.cents) },
                endDate: { units: second.units, revenue: fromCents(second.cents) },
                change: { units: change(second.units, first.units), revenue: change(second.cents / 100, first.cents / 100) },
            };
        })).sort((a, b) => Number(b.endDate.revenue) - Number(a.endDate.revenue));

    const dayResult = (day: Day, result: DayResult) => ({
        date: day.date, weekday: day.weekday, summary: result.summary,
        unattributedOfferOrders: result.unattributedOfferOrders,
    });
    return {
        restaurant: scope.restaurant,
        branch: scope.branch,
        filters: { foodIds },
        startDate: dayResult(startDay, start),
        endDate: dayResult(endDay, end),
        changes: compareSummaries(end.summary, start.summary),
        items,
        offers: offerRows,
    };
};

export type CompareReport = Awaited<ReturnType<typeof buildReport>>;

// ==========================================
// GET /report/compare
// ==========================================
export const getCompareReport = async (req: Request, res: Response) => {
    const query = req.query as unknown as CompareReportQuery;
    const page = Number(query.page ?? 1);
    const limit = Number(query.limit ?? DEFAULT_LIMIT);
    const report = await buildReport(req);
    const totalItems = report.items.length;
    const items = {
        data: report.items.slice((page - 1) * limit, page * limit),
        pagination: { page, limit, totalItems, totalPages: Math.ceil(totalItems / limit) },
    };
    return SuccessResponse(res, { message: "Compare report fetched successfully", data: { ...report, items } });
};

// ==========================================
// GET /report/compare/export  (Excel)
// ==========================================
export const exportCompareReport = async (req: Request, res: Response) => {
    const report = await buildReport(req);
    const file = await buildCompareReportWorkbook(report, (req.query as unknown as CompareReportQuery).lang ?? "ar");
    const name = `compare-report_${report.startDate.date}_${report.endDate.date}`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${name}.xlsx"`);
    res.send(file);
};
