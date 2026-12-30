import { Request, Response } from "express";
import { and, asc, desc, eq, inArray, like, not, or, sql } from "drizzle-orm";
import { db } from "../../models/connection";
import { cashierShifts, categories, food, orderItems, orders, posOrderDetails, posSessions } from "../../models/schema";
import { SuccessResponse } from "../../utils/response";
import { posDetailsJoin } from "../../helpers/posOrderDetails.helper";
import { getResetTime, NOT_SOLD } from "../../helpers/posReport.helper";
import {
    buildDailyReport, buildShiftsReport, orderFilter, reportRange, type PosReportFilters, type PosReportScope,
} from "../../helpers/posAdminReport.helper";
import { getRestaurantId, resolveBranch } from "./financialLedger";

type Query = PosReportFilters & Record<string, string | undefined>;

const readRequest = async (req: Request) => {
    const q = req.query as Query;
    const scope: PosReportScope = { restaurantId: getRestaurantId(req), branchId: resolveBranch(req) };
    const resetTime = await getResetTime(scope.restaurantId);
    const range = reportRange(resetTime, q);
    return {
        q, scope, resetTime, range, period: { from: range.start, to: range.end },
        page: Math.max(1, Number(q.page) || 1), limit: Math.min(100, Math.max(1, Number(q.limit) || 20)),
    };
};

// GET /pos/reports/daily
export const getPosDailyReport = async (req: Request, res: Response) => {
    const { q, scope, range, resetTime, period } = await readRequest(req);
    return SuccessResponse(res, {
        message: "POS daily report fetched successfully", data: { ...period, ...(await buildDailyReport(scope, q, range, resetTime)) },
    });
};

// GET /pos/reports/shifts
export const getPosShiftsReport = async (req: Request, res: Response) => {
    const { q, scope, range, resetTime, period, page, limit } = await readRequest(req);
    const { shifts, pagination } = await buildShiftsReport(scope, q, range, resetTime, page, limit);
    return SuccessResponse(res, { message: "POS shifts report fetched successfully", data: { ...period, shifts }, pagination });
};

// GET /pos/reports/products
export const getPosProductsReport = async (req: Request, res: Response) => {
    const { q, scope, range, period, page, limit } = await readRequest(req);
    const where = and(
        orderFilter(scope, q, range),
        not(inArray(posOrderDetails.posStatus, NOT_SOLD)),
        q.categoryId ? eq(food.categoryid, q.categoryId) : undefined,
        q.search ? or(like(food.name, `%${q.search}%`), like(food.nameAr, `%${q.search}%`)) : undefined,
    );
    const sold = sql<string>`COALESCE(SUM(${orderItems.quantity}), 0)`;
    const refunded = sql<string>`COALESCE(SUM(${orderItems.refundedQuantity}), 0)`;
    const net = sql<string>`COALESCE(SUM(${orderItems.quantity} - ${orderItems.refundedQuantity}), 0)`;
    // The line price without what was refunded: before the coupon, the added tax and the delivery fee
    const sales = sql<string>`CAST(COALESCE(SUM(ROUND(${orderItems.totalPrice} * (${orderItems.quantity} - ${orderItems.refundedQuantity}) / NULLIF(${orderItems.quantity}, 0), 2)), 0) AS DECIMAL(14,2))`;

    const from = <T extends { innerJoin: any }>(query: T) => query
        .innerJoin(orders, eq(orders.id, orderItems.orderId)).innerJoin(posOrderDetails, posDetailsJoin)
        .innerJoin(posSessions, eq(posSessions.id, posOrderDetails.posSessionId)).innerJoin(cashierShifts, eq(cashierShifts.id, posSessions.cashierShiftId))
        .innerJoin(food, eq(food.id, orderItems.foodId)).leftJoin(categories, eq(categories.id, food.categoryid)).where(where);
    const [rows, [total]] = await Promise.all([
        from(db.select({
            foodId: food.id, name: food.name, nameAr: food.nameAr, image: food.image, categoryId: food.categoryid, categoryName: categories.name,
            ordersCount: sql<string>`COUNT(DISTINCT ${orders.id})`, sold, refunded, net, sales,
        }).from(orderItems)).groupBy(food.id, food.name, food.nameAr, food.image, food.categoryid, categories.name)
            .orderBy(desc(q.sortBy === "sales" ? sales : net), asc(food.name), asc(food.id)).limit(limit).offset((page - 1) * limit),
        from(db.select({ products: sql<string>`COUNT(DISTINCT ${food.id})`, sold, refunded, net, sales }).from(orderItems)),
    ]);
    const quantities = (r: { sold: string; refunded: string; net: string; sales: string }) => ({
        quantitySold: Number(r.sold), quantityRefunded: Number(r.refunded), netQuantity: Number(r.net), netSales: Number(r.sales).toFixed(2),
    });
    const totalItems = Number(total.products);
    return SuccessResponse(res, {
        message: "POS products report fetched successfully",
        data: {
            ...period, total: { productsCount: totalItems, ...quantities(total) },
            products: rows.map(({ sold: a, refunded: b, net: c, sales: d, ordersCount, ...r }: any) => ({
                ...r, ordersCount: Number(ordersCount), ...quantities({ sold: a, refunded: b, net: c, sales: d }),
            })),
        },
        pagination: { page, limit, totalItems, totalPages: Math.ceil(totalItems / limit) },
    });
};
