import { Request, Response } from "express";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "../../models/connection";
import { deliveryMen, orderPayments, orders, posOrderDetails } from "../../models/schema";
import { ConflictError, NotFound } from "../../Errors";
import { SuccessResponse } from "../../utils/response";
import { sendPushNotification } from "../../utils/notifications";
import { getCashier } from "../../middlewares/cashierAuth";
import { postLedgerEntry, type DbTx } from "../../helpers/financialLedger.helper";
import { fromCents, toCents, toPositiveCents } from "../../helpers/money.helper";
import { addToDriver, branchDrivers, holdsDriver } from "../../helpers/posDelivery.helper";
import {
    findBranchOrder, hashRequest, keyConflict, lockPosAccounts, lockPosOrder, lockSession, notifyPosOrder, orderPaymentStatus, orderStatus,
    pickSession, readIdempotencyKey, type OrderRow,
} from "../../helpers/posOrder.helper";
import { unprocessable } from "../../helpers/posPricing.helper";
import { runPosTx } from "../../helpers/posSession.helper";
import { notifyPosBranch } from "../../services/socket/socketService";
import { SOCKET_EVENTS } from "../../services/socket/socketEvents";
import { posDetailsJoin, updatePosOrder } from "../../helpers/posOrderDetails.helper";

// GET /delivery-men?available=true
export const getDrivers = async (req: Request, res: Response) => {
    const { restaurantId, branchId } = getCashier(res);
    const drivers = await db.select({
        id: deliveryMen.id, name: deliveryMen.name, phone: deliveryMen.phone, image: deliveryMen.image,
        isOnline: deliveryMen.isOnline, activeOrders: deliveryMen.activeOrdersCount,
    }).from(deliveryMen).where(and(
        branchDrivers(restaurantId, branchId),
        req.query.available === "true" ? and(eq(deliveryMen.isAvailable, true), eq(deliveryMen.activeOrdersCount, 0)) : undefined,
    )).orderBy(asc(deliveryMen.activeOrdersCount), asc(deliveryMen.name));

    // كاش طلبات الـ POS التي سلمها السائق ولم يورده بعد
    const cash = drivers.length ? await db.select({ id: orders.deliveryManId, total: sql<string>`SUM(${orders.totalAmount})` }).from(orders)
        .innerJoin(posOrderDetails, posDetailsJoin).where(and(
            inArray(orders.deliveryManId, drivers.map((d) => d.id)), eq(orders.branchId, branchId),
            eq(posOrderDetails.posStatus, "delivered"), eq(posOrderDetails.posPaymentStatus, "unpaid"),
        )).groupBy(orders.deliveryManId) : [];
    return SuccessResponse(res, {
        message: "Drivers fetched successfully",
        data: drivers.map((d) => ({ ...d, cashOnHand: fromCents(toCents(cash.find((c) => c.id === d.id)?.total ?? "0")) })),
    });
};

// POST /orders/:id/assign  { deliveryManId } — وأيضاً لتغيير السائق قبل الاستلام
export const assignDriver = async (req: Request, res: Response) => {
    const { restaurantId, branchId } = getCashier(res);
    const { deliveryManId } = req.body;
    const { order, changed } = await runPosTx(async (tx) => {
        const order = await lockPosOrder(tx, branchId, req.params.id);
        if (order.orderType !== "delivery") throw new ConflictError("This is not a delivery order", { reason: "INVALID_TRANSITION" });
        if (!["accepted", "preparing", "ready"].includes(order.posStatus!)) {
            throw new ConflictError(`An order that is ${order.posStatus} can't change its driver`, { reason: "INVALID_TRANSITION", status: order.posStatus });
        }
        const [driver] = await tx.select({ id: deliveryMen.id }).from(deliveryMen)
            .where(and(eq(deliveryMen.id, deliveryManId), branchDrivers(restaurantId, branchId))).limit(1);
        if (!driver) throw new NotFound("Driver not found in this branch");
        if (order.deliveryManId === driver.id && holdsDriver(order)) return { order, changed: false };

        if (holdsDriver(order)) await addToDriver(tx, order.deliveryManId!, -1);
        await addToDriver(tx, driver.id, 1);
        const changes = { deliveryManId: driver.id, shippingStatus: "assigned" as const, shippingAssignedAt: new Date() };
        await updatePosOrder(tx, order.id, changes);
        return { order: { ...order, ...changes }, changed: true };
    });
    if (changed) {
        notifyPosBranch(branchId, SOCKET_EVENTS.POS_ORDER_ASSIGNED, { id: order.id, deliveryManId });
        // فشل الإشعار لا يلغي التعيين
        sendPushNotification({
            recipientType: "delivery_man", recipientId: deliveryManId, branchId,
            title: "طلب جديد مُسند إليك", body: `تم إسناد الطلب رقم #${order.dailyOrderNumber || order.orderNumber} إليك.`,
            data: {
                restaurantId, branchId, orderId: order.id, orderNumber: order.orderNumber, dailyOrderNumber: order.dailyOrderNumber,
                status: order.status, type: "ORDER_ASSIGNED",
            },
        }).catch((err) => console.error("[POS] driver notification failed:", err));
    }
    return SuccessResponse(res, { message: "Driver assigned", data: { id: order.id, shippingStatus: order.shippingStatus, deliveryManId } });
};

// POST /orders/:id/collect-cash  { amount?, note? }
export const collectCash = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    const key = readIdempotencyKey(req, cashier);
    const { amount, note } = req.body;
    const asked = amount === undefined || amount === null || amount === "" ? null : toPositiveCents(amount);
    const { id: orderId } = await findBranchOrder(cashier.branchId, req.params.id);
    const hash = hashRequest({ orderId, asked, note: note || null });

    const answer = async (status: number) => {
        const order = await findBranchOrder(cashier.branchId, orderId);
        const [payment] = await db.select({ amount: orderPayments.amount }).from(orderPayments).where(eq(orderPayments.idempotencyKey, key));
        return SuccessResponse(res, {
            message: status === 201 ? "Cash collected" : "Cash already collected",
            data: {
                id: order.id, amount: payment.amount, isCashCollected: true, cashCollectedAt: order.cashCollectedAt,
                status: orderStatus(order), paymentStatus: orderPaymentStatus(order),
            },
        }, status);
    };
    const isRepeated = async (conn: DbTx | typeof db) => {
        const [row] = await conn.select({ hash: orderPayments.requestHash }).from(orderPayments).where(eq(orderPayments.idempotencyKey, key)).limit(1);
        if (row && row.hash !== hash) throw keyConflict();
        return !!row;
    };
    if (await isRepeated(db)) return answer(200);
    const sessionId = await pickSession(req, cashier);

    const saved = await runPosTx(async (tx) => {
        const session = await lockSession(tx, sessionId, cashier.branchId);
        const order = await lockPosOrder(tx, cashier.branchId, orderId);
        if (await isRepeated(tx)) return null;
        if (order.orderType !== "delivery") throw new ConflictError("This is not a delivery order", { reason: "INVALID_TRANSITION" });
        if (order.isCashCollected) throw new ConflictError("The cash of this order was already collected", { reason: "CASH_ALREADY_COLLECTED" });
        if (order.posPaymentStatus !== "unpaid") throw new ConflictError("This order is already paid", { reason: "ALREADY_PAID" });
        // out_for_delivery: السائق رجع بالكاش ولم يضغط "تم التسليم"
        if (!["out_for_delivery", "delivered"].includes(order.posStatus!)) {
            throw new ConflictError(`The driver has no cash for an order that is ${order.posStatus}`, { reason: "INVALID_TRANSITION", status: order.posStatus });
        }
        const total = toCents(order.totalAmount);
        const cents = asked ?? total;
        if (cents > total) throw unprocessable("This is more than the order total", "PAYMENT_EXCEEDS_BALANCE", { totalAmount: order.totalAmount });
        if (cents < total && !note) {
            throw unprocessable(`The order total is ${order.totalAmount}. Write a note to accept less`, "AMOUNT_MISMATCH", { totalAmount: order.totalAmount });
        }

        await lockPosAccounts(tx, session, [session.financialAccountId]);
        const now = new Date();
        await tx.insert(orderPayments).values({
            id: uuidv4(), orderId: order.id, financialAccountId: session.financialAccountId, sessionId: session.id, amount: fromCents(cents),
            note: note || null, idempotencyKey: key, requestHash: hash, createdBy: cashier.id,
        });
        await postLedgerEntry(tx, {
            restaurantId: order.restaurantId, accountId: session.financialAccountId, cashierId: session.cashierId, sessionId: session.id, cents,
            type: "delivery_cash", referenceType: "order", referenceId: order.id, note: note || null, createdBy: cashier.id,
        });
        if (holdsDriver(order)) await addToDriver(tx, order.deliveryManId!, -1);
        const changes: Partial<OrderRow> = {
            posStatus: "completed", status: "delivered", shippingStatus: "delivered", statusChangedAt: now, deliveredAt: order.deliveredAt ?? now,
            posPaymentStatus: cents === total ? "paid" : "partial", paymentStatus: "paid",
            isCashCollected: true, cashCollectedAt: now, cashCollectedBy: cashier.id,
        };
        await updatePosOrder(tx, order.id, changes);
        return { ...order, ...changes };
    }).catch((err: any) => {
        const cause = err?.cause ?? err;
        throw cause?.code === "ER_DUP_ENTRY" && /order_payments_key/.test(cause.sqlMessage ?? "") ? keyConflict() : err;
    });
    if (saved) notifyPosOrder(saved);
    return answer(saved ? 201 : 200);
};
