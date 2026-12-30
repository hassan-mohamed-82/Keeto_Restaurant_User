import { and, asc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { v4 as uuidv4 } from "uuid";
import { db } from "../models/connection";
import {
    halls, hallTables, orderChecks, orderEvents, orderItems, orderPayments, orders, posOrderDetails, type OrderCheck, type PosOrderEvent,
} from "../models/schema";
import { AppError, BadRequest, ConflictError, NotFound } from "../Errors";
import type { DbTx } from "./financialLedger.helper";
import { fromCents, toCents } from "./money.helper";
import { priceToCents } from "./posCatalog.helper";
import { loadMergedTables, lockPosOrder, notifyPosOrder, parseJson, type OrderRow } from "./posOrder.helper";
import { posDetailsJoin, updatePosOrder } from "./posOrderDetails.helper";
import { resolveOrderTaxes } from "./tax.helper";
import { notifyPosBranch } from "../services/socket/socketService";
import { SOCKET_EVENTS } from "../services/socket/socketEvents";

export type ItemRow = typeof orderItems.$inferSelect;

/** A table is busy while its order has one of these. hall_tables.occupied only follows it. */
export const ON_TABLE = ["open", "billing"] as const;

/** The order that a merged order went into, while that one is still open: its guests keep the table. */
const target = alias(posOrderDetails, "target_details");
const heldByTarget = and(
    eq(target.orderId, posOrderDetails.mergedIntoId), eq(posOrderDetails.posStatus, "merged"), inArray(target.posStatus, [...ON_TABLE]),
);

/** The open order on this table: its own, or the one its order was merged into. */
export const findTableOrder = async (conn: DbTx | typeof db, tableId: string) => {
    const [row] = await conn.select({ id: orders.id, orderNumber: orders.orderNumber }).from(orders).innerJoin(posOrderDetails, posDetailsJoin)
        .where(and(eq(posOrderDetails.tableId, tableId), inArray(posOrderDetails.posStatus, [...ON_TABLE]))).limit(1);
    if (row) return row;
    const [held] = await conn.select({ id: orders.id, orderNumber: orders.orderNumber }).from(posOrderDetails)
        .innerJoin(target, heldByTarget).innerJoin(orders, eq(orders.id, target.orderId)).where(eq(posOrderDetails.tableId, tableId)).limit(1);
    return held;
};

/**
 * Locks a table of the branch. Two cashiers opening the same table wait here for each other.
 * forOrderId: this order may already have the table, as one of its merged tables.
 */
export const lockFreeTable = async (tx: DbTx, branchId: string, id: string, forOrderId?: string) => {
    const [table] = await tx.select().from(hallTables).where(eq(hallTables.id, id)).limit(1).for("update");
    const [hall] = table ? await tx.select().from(halls).where(and(eq(halls.id, table.hallId), eq(halls.branchId, branchId))).limit(1) : [];
    if (!table || !hall) throw new NotFound("Table not found in your branch");
    if (!table.status || !hall.status) throw new ConflictError("This table is switched off", { reason: "TABLE_INACTIVE" });
    const busy = await findTableOrder(tx, id);
    if (busy && busy.id !== forOrderId) throw new ConflictError(`Table ${table.tblNumber} is busy`, { reason: "TABLE_OCCUPIED", orderId: busy.id });
    return { table, hall };
};

/** guests can't be more than the chairs of the table. Merged tables count together: the guests keep all of them. */
export const assertFits = (table: { tblNumber: string; capacity: number }, guests: number) => {
    if (guests <= table.capacity) return;
    throw new AppError(`Table ${table.tblNumber} is for ${table.capacity} guests at most`, 422, {
        reason: "TABLE_CAPACITY_EXCEEDED", capacity: table.capacity, guests,
    });
};

export const setOccupied = async (tx: DbTx, tableId: string | null, occupied: boolean) => {
    if (tableId) await tx.update(hallTables).set({ occupied }).where(eq(hallTables.id, tableId));
};

/** The order is closed: its table and every table merged with it are free. */
export const freeTables = async (tx: DbTx, order: OrderRow) => {
    for (const id of [order.tableId, ...(await loadMergedTables(tx, [order.id])).map((t) => t.id)]) await setOccupied(tx, id, false);
};

/** Admin changes that would take the table away from guests who are sitting on it. */
export const assertNoOpenOrder = async (where: { tableId: string } | { hallId: string }) => {
    const [busy] = await db.select({ number: hallTables.tblNumber }).from(posOrderDetails)
        .innerJoin(hallTables, eq(hallTables.id, posOrderDetails.tableId)).leftJoin(target, heldByTarget)
        .where(and(
            or(inArray(posOrderDetails.posStatus, [...ON_TABLE]), isNotNull(target.orderId)),
            "tableId" in where ? eq(hallTables.id, where.tableId) : eq(hallTables.hallId, where.hallId),
        )).limit(1);
    if (busy) throw new ConflictError(`Table ${busy.number} has an open order. Close it on the POS first`, { reason: "TABLE_OCCUPIED" });
};

export const lockDineIn = async (tx: DbTx, branchId: string, id: string) => {
    const order = await lockPosOrder(tx, branchId, id);
    if (order.orderType !== "dine_in") throw new ConflictError("This is not a dine-in order", { reason: "INVALID_TRANSITION", status: order.posStatus });
    if (order.posStatus !== "open" && order.posStatus !== "billing") {
        throw new ConflictError(`This order is ${order.posStatus}`, { reason: "INVALID_TRANSITION", status: order.posStatus });
    }
    return order;
};

export const loadItems = async (tx: DbTx, orderId: string) =>
    tx.select().from(orderItems).where(eq(orderItems.orderId, orderId)).orderBy(asc(orderItems.id));
export const loadChecks = async (tx: DbTx, orderId: string) =>
    tx.select().from(orderChecks).where(eq(orderChecks.orderId, orderId)).orderBy(asc(orderChecks.number));

export const paidCents = async (tx: DbTx, orderId: string) => {
    const [row] = await tx.select({ total: sql<string>`COALESCE(SUM(${orderPayments.amount}), 0)` }).from(orderPayments)
        .where(eq(orderPayments.orderId, orderId));
    return toCents(row.total);
};

export const assertNothingUnsent = (items: ItemRow[]) => {
    const unsent = items.filter((i) => !i.sentAt);
    if (unsent.length) {
        throw new ConflictError("Some items were not sent to the kitchen. Send or remove them first", {
            reason: "UNSENT_ITEMS", orderItemIds: unsent.map((i) => i.id),
        });
    }
    if (!items.some((i) => i.quantity > 0)) throw new ConflictError("This order has no items", { reason: "ORDER_EMPTY" });
};

/** How much of each item is on a check that was already paid. */
export const paidQuantities = (checks: OrderCheck[]) => {
    const map = new Map<string, number>();
    for (const c of checks) {
        if (!c.paidAt) continue;
        for (const i of parseJson<{ orderItemId: string; quantity: number }[]>(c.items, [])) {
            map.set(i.orderItemId, (map.get(i.orderItemId) ?? 0) + i.quantity);
        }
    }
    return map;
};

export const dropUnpaidChecks = async (tx: DbTx, orderId: string) => {
    await tx.delete(orderChecks).where(and(eq(orderChecks.orderId, orderId), isNull(orderChecks.paidAt)));
};

/**
 * New totals after the items changed. Item prices stay as they were when added; tax is on what is
 * left now. Unpaid checks and a printed bill are no longer right, so they are dropped.
 */
export const recalculate = async (tx: DbTx, order: OrderRow): Promise<OrderRow> => {
    const items = await tx.select().from(orderItems).where(and(eq(orderItems.orderId, order.id), gt(orderItems.quantity, 0)));
    const subtotal = items.reduce((t, i) => t + toCents(i.totalPrice), 0);
    const taxes = await resolveOrderTaxes({
        restaurantId: order.restaurantId, branchId: order.branchId, orderSource: "pos", executor: tx,
        items: items.map((i) => ({ foodId: i.foodId, totalPrice: i.totalPrice })),
    });
    await dropUnpaidChecks(tx, order.id);
    const changes = {
        subtotal: fromCents(subtotal), taxAmount: fromCents(priceToCents(taxes.taxAmount)),
        includedTaxAmount: fromCents(priceToCents(taxes.includedTaxAmount)), taxDetails: taxes.taxes,
        totalAmount: fromCents(subtotal + priceToCents(taxes.taxAmount)),
    };
    await updatePosOrder(tx, order.id, { ...changes, posStatus: "open" });
    return { ...order, ...changes, posStatus: "open" };
};

/** Paid in full: closes the order and frees its tables. */
export const completeDineIn = async (tx: DbTx, order: OrderRow): Promise<OrderRow> => {
    const now = new Date();
    const changes = {
        posStatus: "completed", status: "delivered", posPaymentStatus: "paid", paymentStatus: "paid", statusChangedAt: now, deliveredAt: now,
    } as const;
    await dropUnpaidChecks(tx, order.id);
    await updatePosOrder(tx, order.id, changes);
    await freeTables(tx, order);
    return { ...order, ...changes };
};

export const logOrderEvent = async (tx: DbTx, orderId: string, type: PosOrderEvent, createdBy: string, data: Record<string, unknown>) => {
    await tx.insert(orderEvents).values({ id: uuidv4(), orderId, type, data, createdBy });
};

export const notifyTable = (branchId: string, tableId: string | null, state: "free" | "occupied" | "billing", orderId: string | null) => {
    if (tableId) notifyPosBranch(branchId, SOCKET_EVENTS.POS_TABLE_UPDATED, { tableId, state, orderId });
};

/** Tells every terminal how the order and its tables are now. Merged tables carry the same orderId. */
export const notifyDineIn = (order: OrderRow) => {
    notifyPosOrder(order);
    const busy = order.posStatus === "open" || order.posStatus === "billing";
    const state = busy ? (order.posStatus === "billing" ? "billing" : "occupied") : "free";
    notifyTable(order.branchId!, order.tableId, state, busy ? order.id : null);
    loadMergedTables(db, [order.id])
        .then((tables) => tables.forEach((t) => notifyTable(order.branchId!, t.id, state, busy ? order.id : null)))
        .catch((err) => console.error("Merged tables notice error:", err));
};

export const badItem = (id: string) => new BadRequest(`Item ${id} is not in this order`);
