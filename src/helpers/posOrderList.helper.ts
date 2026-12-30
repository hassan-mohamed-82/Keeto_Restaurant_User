import { and, count, desc, eq, gte, inArray, isNotNull, isNull, like, lte, or, type SQL } from "drizzle-orm";
import { db } from "../models/connection";
import { branches, cashierMen, cashiers, hallTables, orders, posOrderDetails, posSessions, POS_ORDER_STATUSES, users } from "../models/schema";
import { BadRequest } from "../Errors";
import { parseFilterDate } from "../utils/filterDate";
import { excludeUnpaidVisaOrders, VALID_ORDER_STATUSES } from "./order.helper";
import { posDetailsJoin, posOrderColumns } from "./posOrderDetails.helper";
import { orderPaymentStatus, orderStatus } from "./posOrder.helper";

type Query = Record<string, string | undefined>;

const statusFilter = (value: string | undefined) => {
    const statuses = (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const pos = POS_ORDER_STATUSES.filter((s) => statuses.includes(s));
    const online = VALID_ORDER_STATUSES.filter((s) => statuses.includes(s));
    const unknown = statuses.find((s) => !(pos as string[]).includes(s) && !(online as string[]).includes(s));
    if (unknown) throw new BadRequest(`Unknown status "${unknown}"`);
    return statuses.length ? or(
        pos.length ? inArray(posOrderDetails.posStatus, pos) : undefined,
        online.length ? and(isNull(posOrderDetails.posStatus), inArray(orders.status, online)) : undefined,
    ) : undefined;
};

/** Filters shared by the cashier's order list and the admin's POS orders. */
export const orderFilters = (q: Query, scope: SQL | undefined) => {
    const search = q.search?.trim();
    return and(
        scope,
        excludeUnpaidVisaOrders(),
        statusFilter(q.status),
        q.source === "pos" ? isNotNull(posOrderDetails.posStatus) : q.source === "online" ? isNull(posOrderDetails.posStatus) : undefined,
        q.orderType ? eq(orders.orderType, q.orderType as "takeaway") : undefined,
        q.sessionId ? eq(posOrderDetails.posSessionId, q.sessionId) : undefined,
        q.groupModuleId ? eq(posOrderDetails.groupModuleId, q.groupModuleId) : undefined,
        q.deliveryManId ? eq(orders.deliveryManId, q.deliveryManId) : undefined,
        q.tableId ? eq(posOrderDetails.tableId, q.tableId) : undefined,
        q.cashierManId ? eq(posOrderDetails.cashierManId, q.cashierManId) : undefined,
        q.cashPointId ? eq(posSessions.cashierId, q.cashPointId) : undefined,
        q.paymentStatus ? eq(posOrderDetails.posPaymentStatus, q.paymentStatus as "paid") : undefined,
        q.from ? gte(orders.createdAt, parseFilterDate(q.from, "start")) : undefined,
        q.to ? lte(orders.createdAt, parseFilterDate(q.to, "end")) : undefined,
        search ? or(
            like(orders.orderNumber, `%${search}%`), like(users.phone, `%${search}%`),
            /^#?\d{1,6}$/.test(search) ? eq(orders.dailyOrderNumber, Number(search.replace("#", ""))) : undefined,
        ) : undefined,
    );
};

export const listOrders = async (q: Query, scope: SQL | undefined) => {
    const page = Math.max(1, Number(q.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(q.limit) || 20));
    const where = orderFilters(q, scope);
    const [[{ n }], rows] = await Promise.all([
        db.select({ n: count() }).from(orders).leftJoin(posOrderDetails, posDetailsJoin)
            .leftJoin(posSessions, eq(posSessions.id, posOrderDetails.posSessionId))
            .leftJoin(users, eq(users.id, orders.userId)).where(where),
        db.select({
            order: posOrderColumns, customerName: users.name, customerPhone: users.phone, tableNumber: hallTables.tblNumber,
            branchName: branches.name, cashierName: cashierMen.name, cashPointId: cashiers.id, cashPointName: cashiers.name,
        }).from(orders).leftJoin(posOrderDetails, posDetailsJoin)
            .leftJoin(posSessions, eq(posSessions.id, posOrderDetails.posSessionId))
            .leftJoin(users, eq(users.id, orders.userId)).leftJoin(hallTables, eq(hallTables.id, posOrderDetails.tableId))
            .leftJoin(branches, eq(branches.id, orders.branchId)).leftJoin(cashierMen, eq(cashierMen.id, posOrderDetails.cashierManId))
            .leftJoin(cashiers, eq(cashiers.id, posSessions.cashierId))
            .where(where).orderBy(desc(orders.createdAt), desc(orders.id)).limit(limit).offset((page - 1) * limit),
    ]);
    return { rows, pagination: { page, limit, totalItems: n, totalPages: Math.ceil(n / limit) } };
};
export type ListedOrder = Awaited<ReturnType<typeof listOrders>>["rows"][number];

export const presentListed = ({ order, customerName, tableNumber }: ListedOrder) => ({
    id: order.id, orderNumber: order.orderNumber, dailyOrderNumber: order.dailyOrderNumber, orderType: order.orderType,
    orderSource: order.orderSource, status: orderStatus(order), paymentStatus: orderPaymentStatus(order),
    groupModuleId: order.groupModuleId, deliveryManId: order.deliveryManId,
    tableId: order.tableId, tableNumber, guests: order.guests, totalAmount: order.totalAmount, customerName: customerName ?? null, createdAt: order.createdAt,
});
