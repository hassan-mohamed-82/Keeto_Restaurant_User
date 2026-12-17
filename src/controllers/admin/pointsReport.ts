import { Request, Response } from "express";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";
import { and, asc, count, desc, eq, gt, gte, inArray, like, lte, ne, or, SQL, sql } from "drizzle-orm";
import { db } from "../../models/connection";
import {
    branches,
    food,
    orders,
    pointsProducts,
    redeemRequests,
    restaurants,
    userPointsTransactions as transactions,
    userRestaurantPoints,
    users,
} from "../../models/schema";
import { BadRequest, ForbiddenError, NotFound, UnauthorizedError } from "../../Errors";
import { SuccessResponse } from "../../utils/response";
import { activeFoodCondition } from "../../helpers/foodConditions";
import {
    averagePointValue,
    buildPointsSummary,
    formatPointValue,
    pointsCost,
    productPointValue,
} from "../../helpers/pointsReport.helper";
import { buildPointsReportWorkbook } from "../../services/pointsReportExcel.service";
import type { PointsReportQuery, PointsTransactionsQuery } from "../../validation/admin/report";

dayjs.extend(utc);
dayjs.extend(timezone);
const TIMEZONE = "Africa/Cairo";
const MAX_EXPORT_ROWS = 50_000;

// ==========================================
// Scope: restaurant + branch + period
// ==========================================
interface Scope {
    restaurant: { id: string; name: string };
    branch: { id: string; name: string } | null;
    period: { startDate: string | null; endDate: string | null };
    /** Conditions on user_points_transactions (joined with orders). */
    movement: SQL[];
    /** Conditions on redeem_requests, which are not linked to a branch. */
    requests: SQL[];
}

const parseDay = (value: string, field: string) => {
    const date = dayjs.tz(value, TIMEZONE);
    if (!date.isValid() || date.format("YYYY-MM-DD") !== value) throw new BadRequest(`${field} is not a valid date`);
    return date;
};

const loadScope = async (req: Request): Promise<Scope> => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new UnauthorizedError("Unauthorized");
    const { startDate, endDate, branchId: requested } = req.query as PointsReportQuery;

    // مستخدم مربوط بفرع يشوف فرعه فقط. الـ owner يشوف كل الفروع
    const own = req.user?.type === "owner" ? undefined : req.user?.branchId || undefined;
    if (own && requested && requested !== own) {
        throw new ForbiddenError("You can only access resources in your branch");
    }
    const branchId = own ?? (requested || undefined);

    if (startDate && endDate && startDate > endDate) throw new BadRequest("startDate must be before endDate");
    const from = startDate ? parseDay(startDate, "startDate").startOf("day").toDate() : undefined;
    const to = endDate ? parseDay(endDate, "endDate").endOf("day").toDate() : undefined;

    const [restaurant] = await db.select({ id: restaurants.id, name: restaurants.name }).from(restaurants)
        .where(eq(restaurants.id, restaurantId)).limit(1);
    if (!restaurant) throw new NotFound("Restaurant not found");

    let branch: Scope["branch"] = null;
    if (branchId) {
        [branch] = await db.select({ id: branches.id, name: branches.name }).from(branches)
            .where(and(eq(branches.id, branchId), eq(branches.restaurantId, restaurantId))).limit(1);
        if (!branch) throw new NotFound("Branch not found");
    }

    const movement = [eq(transactions.restaurantId, restaurantId)];
    const requests = [eq(redeemRequests.restaurantId, restaurantId)];
    if (from) {
        movement.push(gte(transactions.createdAt, from));
        requests.push(gte(redeemRequests.createdAt, from));
    }
    if (to) {
        movement.push(lte(transactions.createdAt, to));
        requests.push(lte(redeemRequests.createdAt, to));
    }
    if (branch) movement.push(eq(orders.branchId, branch.id));

    return { restaurant, branch, period: { startDate: startDate ?? null, endDate: endDate ?? null }, movement, requests };
};

// ==========================================
// SQL pieces
// Every movement joins at most one order, one redeem request (its code is unique)
// and one food, so rows are never multiplied and the SUMs stay correct.
// ==========================================
const isEarn = sql`${transactions.type} = 'earn'`;
const isRedeem = sql`${transactions.type} = 'redeem'`;
const isVoided = sql`COALESCE(${orders.status} IN ('cancelled', 'rejected', 'refund', 'failed'), FALSE)`;
const joinOrder = eq(transactions.orderId, orders.id);
const joinRequest = and(
    eq(transactions.type, "redeem"),
    eq(redeemRequests.code, orders.redeemCode),
    eq(redeemRequests.restaurantId, transactions.restaurantId),
);
const joinFood = eq(food.id, redeemRequests.foodId);

const sumIf = (condition: SQL, value: SQL | typeof transactions.points) =>
    sql<number>`COALESCE(SUM(CASE WHEN ${condition} THEN ${value} ELSE 0 END), 0)`.mapWith(Number);
const distinctIf = (condition: SQL, value: typeof transactions.userId | typeof transactions.orderId) =>
    sql<number>`COUNT(DISTINCT CASE WHEN ${condition} THEN ${value} END)`.mapWith(Number);

const earnedPoints = sumIf(isEarn, transactions.points);
const redeemedPoints = sumIf(isRedeem, transactions.points);
// الفرق بين الرصيدين يحفظ إشارة التعديل اليدوي (زيادة أو خصم)
const adjustedPoints = sumIf(
    sql`${transactions.type} = 'manual_adjust'`, sql`${transactions.balanceAfter} - ${transactions.balanceBefore}`,
);
const redemptionsCount = sumIf(isRedeem, sql`1`);
const redeemedCost = sumIf(sql`${isRedeem} AND NOT ${isVoided}`, sql`COALESCE(${food.price}, 0)`);

// ==========================================
// Queries
// ==========================================
const loadProducts = async (scope: Scope) => {
    const [enrolled, redeemed] = await Promise.all([
        db.select({
            foodId: food.id, name: food.name, nameAr: food.nameAr, nameFr: food.nameFr, image: food.image,
            price: food.price, pointsEarned: food.points,
            pointsRequired: pointsProducts.pointsRequiredForRedeem,
            // نفس شروط الاستبدال في تطبيق العميل
            isRedeemable: sql<boolean>`COALESCE(${and(
                eq(pointsProducts.isActive, true),
                gt(pointsProducts.pointsRequiredForRedeem, 0),
                eq(food.status, "active"),
                ne(food.sold_by, "weight"),
                activeFoodCondition,
            )}, FALSE)`.mapWith(Boolean),
        }).from(pointsProducts)
            .innerJoin(food, eq(pointsProducts.foodId, food.id))
            .where(eq(pointsProducts.restaurantId, scope.restaurant.id)),
        db.select({
            foodId: food.id, name: food.name, nameAr: food.nameAr, nameFr: food.nameFr, image: food.image,
            price: food.price, pointsEarned: food.points,
            timesRedeemed: redemptionsCount, pointsSpent: redeemedPoints, redeemedCost,
        }).from(transactions)
            .innerJoin(orders, joinOrder)
            .innerJoin(redeemRequests, joinRequest)
            .innerJoin(food, joinFood)
            .where(and(...scope.movement))
            .groupBy(food.id, food.name, food.nameAr, food.nameFr, food.image, food.price, food.points),
    ]);

    const usage = new Map(redeemed.map((r) => [r.foodId, r]));
    const enrolledIds = new Set(enrolled.map((p) => p.foodId));
    const products = [
        ...enrolled.map((p) => ({ ...p, inProgram: true })),
        // منتجات خرجت من البرنامج لكن تم استبدالها خلال الفترة
        ...redeemed.filter((r) => !enrolledIds.has(r.foodId))
            .map((r) => ({ ...r, pointsRequired: null, inProgram: false, isRedeemable: false })),
    ];

    const rows = products.map((p) => ({
        foodId: p.foodId,
        name: p.name,
        nameAr: p.nameAr,
        nameFr: p.nameFr,
        image: p.image,
        price: p.price,
        pointsEarnedPerItem: p.pointsEarned ?? 0,
        pointsRequired: p.pointsRequired,
        pointValue: formatPointValue(productPointValue(p.price, p.pointsRequired)),
        inProgram: p.inProgram,
        isRedeemable: p.isRedeemable,
        timesRedeemed: usage.get(p.foodId)?.timesRedeemed ?? 0,
        pointsSpent: usage.get(p.foodId)?.pointsSpent ?? 0,
        redeemedCost: (usage.get(p.foodId)?.redeemedCost ?? 0).toFixed(2),
    })).sort((a, b) => b.pointsSpent - a.pointsSpent || a.name.localeCompare(b.name));
    return { rows, pointValue: averagePointValue(products) };
};

const loadTotals = async (scope: Scope) => {
    const [[totals], [revenue]] = await Promise.all([
        db.select({
            earned: earnedPoints,
            redeemed: redeemedPoints,
            adjusted: adjustedPoints,
            redemptions: redemptionsCount,
            voidedRedemptions: sumIf(sql`${isRedeem} AND ${isVoided}`, sql`1`),
            voidedPoints: sumIf(sql`${isRedeem} AND ${isVoided}`, transactions.points),
            unpricedRedemptions: sumIf(sql`${isRedeem} AND NOT ${isVoided} AND ${food.id} IS NULL`, sql`1`),
            redeemedCost,
            earningCustomers: distinctIf(isEarn, transactions.userId),
            redeemingCustomers: distinctIf(isRedeem, transactions.userId),
            earningOrders: distinctIf(isEarn, transactions.orderId),
        }).from(transactions)
            .leftJoin(orders, joinOrder)
            .leftJoin(redeemRequests, joinRequest)
            .leftJoin(food, joinFood)
            .where(and(...scope.movement)),
        // كل طلب مرة واحدة حتى لو له أكثر من حركة كسب
        db.select({ total: sql<number>`COALESCE(SUM(${orders.totalAmount}), 0)`.mapWith(Number) }).from(orders)
            .where(inArray(
                orders.id,
                db.select({ id: orders.id }).from(transactions).innerJoin(orders, joinOrder)
                    .where(and(...scope.movement, eq(transactions.type, "earn"))),
            )),
    ]);
    return { ...totals, earningOrdersRevenue: revenue.total };
};

const loadBalances = async (scope: Scope) => {
    if (scope.branch) return null;
    const [row] = await db.select({
        customers: count(),
        points: sql<number>`COALESCE(SUM(${userRestaurantPoints.points}), 0)`.mapWith(Number),
    }).from(userRestaurantPoints)
        .where(and(eq(userRestaurantPoints.restaurantId, scope.restaurant.id), gt(userRestaurantPoints.points, 0)));
    return row;
};

const loadRequests = async (scope: Scope) => {
    if (scope.branch) return null;
    // كود pending انتهى وقته يُعتبر expired حتى لو لم تُحدّث حالته بعد
    const status = sql<"pending" | "used" | "expired" | "cancelled">`CASE WHEN ${redeemRequests.status} = 'pending'
        AND ${lte(redeemRequests.expiresAt, new Date())} THEN 'expired' ELSE ${redeemRequests.status} END`;
    const rows = await db.select({ status: status.as("request_status"), total: count() }).from(redeemRequests)
        .where(and(...scope.requests)).groupBy(sql`request_status`);
    const result = { total: 0, pending: 0, used: 0, expired: 0, cancelled: 0 };
    for (const row of rows) {
        result[row.status] = row.total;
        result.total += row.total;
    }
    return result;
};

const loadDaily = async (scope: Scope) => {
    // التجميع بالساعة (UTC) ثم تحويلها ليوم القاهرة، حتى يظل صحيحاً مع التوقيت الصيفي
    const hour = sql<Date>`DATE_FORMAT(${transactions.createdAt}, '%Y-%m-%d %H:00:00')`.mapWith(transactions.createdAt);
    const rows = await db.select({
        hour: hour.as("movement_hour"),
        earned: earnedPoints, redeemed: redeemedPoints, adjusted: adjustedPoints,
    }).from(transactions).leftJoin(orders, joinOrder)
        .where(and(...scope.movement)).groupBy(sql`movement_hour`).orderBy(sql`movement_hour`);

    const days = new Map<string, { date: string; earned: number; redeemed: number; adjusted: number }>();
    for (const row of rows) {
        const date = dayjs(row.hour).tz(TIMEZONE).format("YYYY-MM-DD");
        const day = days.get(date) ?? { date, earned: 0, redeemed: 0, adjusted: 0 };
        day.earned += row.earned;
        day.redeemed += row.redeemed;
        day.adjusted += row.adjusted;
        days.set(date, day);
    }
    return [...days.values()];
};

const searchCondition = (search?: string): SQL | undefined => {
    const text = search?.trim();
    if (!text) return undefined;
    const pattern = `%${text.replace(/[\\%_]/g, "\\$&")}%`;
    return or(like(users.name, pattern), like(users.phone, pattern), like(users.email, pattern));
};

interface Page { limit: number; offset: number }

/** Customers who hold points now or moved points in the period (in a branch report: only the latter). */
const loadCustomers = async (scope: Scope, query: PointsReportQuery, pointValue: number | null, page: Page) => {
    const activity = db.select({
        userId: transactions.userId,
        earned: earnedPoints.as("earned"),
        redeemed: redeemedPoints.as("redeemed"),
        adjusted: adjustedPoints.as("adjusted"),
        redemptions: redemptionsCount.as("redemptions"),
        redeemedCost: redeemedCost.as("redeemed_cost"),
        lastActivityAt: sql<Date | null>`MAX(${transactions.createdAt})`.mapWith(transactions.createdAt).as("last_activity_at"),
    }).from(transactions)
        .leftJoin(orders, joinOrder)
        .leftJoin(redeemRequests, joinRequest)
        .leftJoin(food, joinFood)
        .where(and(...scope.movement))
        .groupBy(transactions.userId)
        .as("activity");

    const hasActivity = sql`${activity.userId} IS NOT NULL`;
    const where = and(
        eq(userRestaurantPoints.restaurantId, scope.restaurant.id),
        scope.branch ? hasActivity : or(gt(userRestaurantPoints.points, 0), hasActivity),
        searchCondition(query.search),
    );

    const sortColumns = {
        balance: userRestaurantPoints.points,
        earned: sql`COALESCE(${activity.earned}, 0)`,
        redeemed: sql`COALESCE(${activity.redeemed}, 0)`,
        redeemedCost: sql`COALESCE(${activity.redeemedCost}, 0)`,
        lastActivity: sql`${activity.lastActivityAt}`,
        name: users.name,
    };
    const column = sortColumns[query.sortBy ?? "balance"];

    const [[{ total }], rows] = await Promise.all([
        db.select({ total: count() }).from(userRestaurantPoints)
            .innerJoin(users, eq(users.id, userRestaurantPoints.userId))
            .leftJoin(activity, eq(activity.userId, userRestaurantPoints.userId))
            .where(where),
        db.select({
            userId: users.id, name: users.name, phone: users.phone, email: users.email, photo: users.photo,
            balance: userRestaurantPoints.points,
            totalOrders: userRestaurantPoints.totalOrders,
            earned: activity.earned, redeemed: activity.redeemed, adjusted: activity.adjusted,
            redemptions: activity.redemptions, redeemedCost: activity.redeemedCost, lastActivityAt: activity.lastActivityAt,
        }).from(userRestaurantPoints)
            .innerJoin(users, eq(users.id, userRestaurantPoints.userId))
            .leftJoin(activity, eq(activity.userId, userRestaurantPoints.userId))
            .where(where)
            .orderBy(query.sortOrder === "asc" ? asc(column) : desc(column), asc(users.id))
            .limit(page.limit).offset(page.offset),
    ]);

    return {
        total,
        rows: rows.map((r) => ({
            userId: r.userId, name: r.name, phone: r.phone, email: r.email, photo: r.photo,
            totalOrders: r.totalOrders,
            balance: r.balance,
            balanceCost: pointsCost(r.balance, pointValue),
            earned: r.earned ?? 0,
            redeemed: r.redeemed ?? 0,
            adjusted: r.adjusted ?? 0,
            redemptions: r.redemptions ?? 0,
            redeemedCost: (r.redeemedCost ?? 0).toFixed(2),
            lastActivityAt: r.lastActivityAt,
        })),
    };
};

const loadTransactions = async (scope: Scope, query: PointsTransactionsQuery, page: Page) => {
    const where = and(
        ...scope.movement,
        query.type ? eq(transactions.type, query.type) : undefined,
        query.userId ? eq(transactions.userId, query.userId) : undefined,
        searchCondition(query.search),
    );

    const [[{ total }], rows] = await Promise.all([
        db.select({ total: count() }).from(transactions)
            .innerJoin(users, eq(users.id, transactions.userId))
            .leftJoin(orders, joinOrder)
            .where(where),
        db.select({
            id: transactions.id,
            createdAt: transactions.createdAt,
            type: transactions.type,
            points: transactions.points,
            balanceBefore: transactions.balanceBefore,
            balanceAfter: transactions.balanceAfter,
            note: transactions.note,
            customer: { id: users.id, name: users.name, phone: users.phone },
            orderId: orders.id, orderNumber: orders.orderNumber, orderStatus: orders.status, orderTotal: orders.totalAmount,
            branchId: branches.id, branchName: branches.name,
            redeemCode: redeemRequests.code,
            foodId: food.id, foodName: food.name, foodNameAr: food.nameAr, foodPrice: food.price,
            isVoided: sql<boolean>`${isRedeem} AND ${isVoided}`.mapWith(Boolean),
        }).from(transactions)
            .innerJoin(users, eq(users.id, transactions.userId))
            .leftJoin(orders, joinOrder)
            .leftJoin(branches, eq(branches.id, orders.branchId))
            .leftJoin(redeemRequests, joinRequest)
            .leftJoin(food, joinFood)
            .where(where)
            .orderBy(desc(transactions.createdAt), desc(transactions.id))
            .limit(page.limit).offset(page.offset),
    ]);

    return {
        total,
        rows: rows.map((r) => ({
            id: r.id,
            createdAt: r.createdAt,
            type: r.type,
            points: r.points,
            // بالإشارة: + زيادة في رصيد العميل، - خصم منه
            change: r.balanceAfter - r.balanceBefore,
            balanceBefore: r.balanceBefore,
            balanceAfter: r.balanceAfter,
            customer: r.customer,
            branch: r.branchId ? { id: r.branchId, name: r.branchName } : null,
            order: r.orderId
                ? { id: r.orderId, orderNumber: r.orderNumber, status: r.orderStatus, totalAmount: r.orderTotal }
                : null,
            redemption: r.type === "redeem" ? {
                code: r.redeemCode,
                product: r.foodId ? { id: r.foodId, name: r.foodName, nameAr: r.foodNameAr } : null,
                isVoided: r.isVoided,
                cost: r.isVoided ? "0.00" : r.foodPrice,
            } : null,
            note: r.note,
        })),
    };
};

export type PointsCustomerRow = Awaited<ReturnType<typeof loadCustomers>>["rows"][number];
export type PointsProductRow = Awaited<ReturnType<typeof loadProducts>>["rows"][number];
export type PointsTransactionRow = Awaited<ReturnType<typeof loadTransactions>>["rows"][number];
export type PointsDailyRow = Awaited<ReturnType<typeof loadDaily>>[number];
export type PointsRequestCounts = Awaited<ReturnType<typeof loadRequests>>;

const loadReport = async (scope: Scope, query: PointsReportQuery, page: Page) => {
    const products = await loadProducts(scope);
    const [totals, balances, requests, daily, customers] = await Promise.all([
        loadTotals(scope),
        loadBalances(scope),
        loadRequests(scope),
        loadDaily(scope),
        loadCustomers(scope, query, products.pointValue, page),
    ]);
    return {
        summary: { ...buildPointsSummary(totals, balances, products.pointValue), redeemRequests: requests },
        products: products.rows, daily, customers,
    };
};

const readPage = (query: { page?: string; limit?: string }) => {
    const page = Math.max(1, parseInt(query.page ?? "1", 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(query.limit ?? "20", 10) || 20));
    return { page, limit, offset: (page - 1) * limit };
};
const pagination = (p: { page: number; limit: number }, total: number) =>
    ({ page: p.page, limit: p.limit, total, totalPages: Math.ceil(total / p.limit) });

// ==========================================
// GET /report/points
// ==========================================
export const getPointsReport = async (req: Request, res: Response) => {
    const query = req.query as PointsReportQuery;
    const scope = await loadScope(req);
    const page = readPage(query);
    const { customers, ...report } = await loadReport(scope, query, page);

    return SuccessResponse(res, {
        message: "Points report fetched successfully",
        data: {
            restaurant: scope.restaurant, branch: scope.branch, period: scope.period,
            ...report,
            customers: customers.rows,
        },
        pagination: pagination(page, customers.total),
    });
};

// ==========================================
// GET /report/points/transactions
// ==========================================
export const getPointsReportTransactions = async (req: Request, res: Response) => {
    const query = req.query as PointsTransactionsQuery;
    const scope = await loadScope(req);
    const page = readPage(query);
    const { rows, total } = await loadTransactions(scope, query, page);

    return SuccessResponse(res, {
        message: "Points transactions fetched successfully",
        data: rows,
        pagination: pagination(page, total),
    });
};

// ==========================================
// GET /report/points/export  (Excel، كل الصفوف بدون ترقيم)
// ==========================================
export const exportPointsReport = async (req: Request, res: Response) => {
    const query = req.query as PointsReportQuery;
    const scope = await loadScope(req);
    const all = { limit: MAX_EXPORT_ROWS, offset: 0 };
    const [report, movements] = await Promise.all([
        loadReport(scope, query, all),
        loadTransactions(scope, { search: query.search }, all),
    ]);
    if (report.customers.total > MAX_EXPORT_ROWS || movements.total > MAX_EXPORT_ROWS) {
        throw new BadRequest(`The export is limited to ${MAX_EXPORT_ROWS} rows. Use a shorter period or a search`);
    }

    const file = await buildPointsReportWorkbook({
        restaurantName: scope.restaurant.name,
        branchName: scope.branch?.name ?? null,
        period: scope.period,
        summary: report.summary,
        customers: report.customers.rows,
        products: report.products,
        daily: report.daily,
        transactions: movements.rows,
    });
    const name = ["points-report", scope.period.startDate, scope.period.endDate].filter(Boolean).join("_");
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${name}.xlsx"`);
    res.send(file);
};
