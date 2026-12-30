import { Request, Response } from "express";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "../../models/connection";
import { deliveryMen, FinancialAccounts, orderPayments, orders, posOrderDetails, users, type PosSession } from "../../models/schema";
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

const MAX_PENDING = 500, MAX_COLLECTED = 100;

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

const findDriver = async (tx: DbTx, restaurantId: string, branchId: string, id: string) => {
    const [driver] = await tx.select({ id: deliveryMen.id, name: deliveryMen.name }).from(deliveryMen)
        .where(and(eq(deliveryMen.id, id), branchDrivers(restaurantId, branchId))).limit(1);
    if (!driver) throw new NotFound("Driver not found in this branch");
    return driver;
};

const about = (order: OrderRow) => ({ orderId: order.id, orderNumber: order.orderNumber, dailyOrderNumber: order.dailyOrderNumber });

const assertAssignable = (order: OrderRow) => {
    if (order.orderType !== "delivery") throw new ConflictError("This is not a delivery order", { reason: "INVALID_TRANSITION", ...about(order) });
    if (!["accepted", "preparing", "ready"].includes(order.posStatus!)) {
        throw new ConflictError(`An order that is ${order.posStatus} can't change its driver`, { reason: "INVALID_TRANSITION", status: order.posStatus, ...about(order) });
    }
};

/** Gives a locked order to a driver, also instead of another one, until it is picked up. */
const giveToDriver = async (tx: DbTx, order: OrderRow, driverId: string) => {
    if (order.deliveryManId === driverId && holdsDriver(order)) return { order, changed: false };

    if (holdsDriver(order)) await addToDriver(tx, order.deliveryManId!, -1);
    await addToDriver(tx, driverId, 1);
    const changes = { deliveryManId: driverId, shippingStatus: "assigned" as const, shippingAssignedAt: new Date() };
    await updatePosOrder(tx, order.id, changes);
    return { order: { ...order, ...changes }, changed: true };
};

/** One push for all the orders given together. A failed push doesn't undo the assignment. */
const tellDriver = (list: OrderRow[], deliveryManId: string) => {
    if (!list.length) return;
    const [first] = list, branchId = first.branchId!;
    for (const o of list) notifyPosBranch(branchId, SOCKET_EVENTS.POS_ORDER_ASSIGNED, { id: o.id, deliveryManId });
    sendPushNotification({
        recipientType: "delivery_man", recipientId: deliveryManId, branchId,
        title: list.length > 1 ? "طلبات جديدة مُسندة إليك" : "طلب جديد مُسند إليك",
        body: list.length > 1 ? `تم إسناد ${list.length} طلب إليك.` : `تم إسناد الطلب رقم #${first.dailyOrderNumber || first.orderNumber} إليك.`,
        data: {
            restaurantId: first.restaurantId, branchId, orderId: first.id, orderNumber: first.orderNumber, dailyOrderNumber: first.dailyOrderNumber,
            status: first.status, type: "ORDER_ASSIGNED", ...(list.length > 1 ? { orderIds: list.map((o) => o.id) } : {}),
        },
    }).catch((err) => console.error("[POS] driver notification failed:", err));
};

// POST /orders/:id/assign  { deliveryManId } — وأيضاً لتغيير السائق قبل الاستلام
export const assignDriver = async (req: Request, res: Response) => {
    const { restaurantId, branchId } = getCashier(res);
    const { deliveryManId } = req.body;
    const { order, changed } = await runPosTx(async (tx) => {
        const order = await lockPosOrder(tx, branchId, req.params.id);
        assertAssignable(order);
        const driver = await findDriver(tx, restaurantId, branchId, deliveryManId);
        return giveToDriver(tx, order, driver.id);
    });
    if (changed) tellDriver([order], deliveryManId);
    return SuccessResponse(res, { message: "Driver assigned", data: { id: order.id, shippingStatus: order.shippingStatus, deliveryManId } });
};

/** Locks in one fixed order, so two cashiers with the same orders wait instead of deadlocking. */
const lockOrders = async (tx: DbTx, branchId: string, ids: string[]) => {
    const list: OrderRow[] = [];
    for (const id of [...ids].sort()) {
        list.push(await lockPosOrder(tx, branchId, id).catch((err) => {
            if (err instanceof NotFound) throw new NotFound(`Order ${id} not found`);
            throw err;
        }));
    }
    return list;
};
const sumTotals = (list: OrderRow[]) => fromCents(list.reduce((t, o) => t + toCents(o.totalAmount), 0));

// POST /delivery-men/assign-orders  { deliveryManId, orderIds } — كلها أو ولا واحد
export const assignOrders = async (req: Request, res: Response) => {
    const { restaurantId, branchId } = getCashier(res);
    const { deliveryManId, orderIds } = req.body as { deliveryManId: string; orderIds: string[] };
    const { driver, results } = await runPosTx(async (tx) => {
        const list = await lockOrders(tx, branchId, orderIds);
        list.forEach(assertAssignable);
        const driver = await findDriver(tx, restaurantId, branchId, deliveryManId);
        const results: Awaited<ReturnType<typeof giveToDriver>>[] = [];
        for (const order of list) results.push(await giveToDriver(tx, order, driver.id));
        return { driver, results };
    });
    tellDriver(results.filter((r) => r.changed).map((r) => r.order), driver.id);

    const list = results.map((r) => r.order), unpaid = list.filter((o) => o.posPaymentStatus === "unpaid");
    return SuccessResponse(res, {
        message: "Orders assigned",
        data: {
            deliveryManId: driver.id, deliveryManName: driver.name, ordersCount: list.length,
            cashToCollect: sumTotals(unpaid), paidAmount: sumTotals(list.filter((o) => o.posPaymentStatus !== "unpaid")),
            orders: list.map((o) => ({
                id: o.id, orderNumber: o.orderNumber, dailyOrderNumber: o.dailyOrderNumber, status: orderStatus(o),
                shippingStatus: o.shippingStatus, totalAmount: o.totalAmount, paymentStatus: orderPaymentStatus(o),
            })),
        },
    });
};

const isRepeatedKey = async (conn: DbTx | typeof db, key: string, hash: string) => {
    const [row] = await conn.select({ hash: orderPayments.requestHash }).from(orderPayments).where(eq(orderPayments.idempotencyKey, key)).limit(1);
    if (row && row.hash !== hash) throw keyConflict();
    return !!row;
};
const sameKeyError = (err: any) => {
    const cause = err?.cause ?? err;
    return cause?.code === "ER_DUP_ENTRY" && /order_payments_key/.test(cause.sqlMessage ?? "") ? keyConflict() : err;
};

const assertCollectable = (order: OrderRow) => {
    if (order.orderType !== "delivery") throw new ConflictError("This is not a delivery order", { reason: "INVALID_TRANSITION", ...about(order) });
    if (order.isCashCollected) throw new ConflictError("The cash of this order was already collected", { reason: "CASH_ALREADY_COLLECTED", ...about(order) });
    if (order.posPaymentStatus !== "unpaid") throw new ConflictError("This order is already paid", { reason: "ALREADY_PAID", ...about(order) });
    // out_for_delivery: السائق رجع بالكاش ولم يضغط "تم التسليم"
    if (!["out_for_delivery", "delivered"].includes(order.posStatus!)) {
        throw new ConflictError(`The driver has no cash for an order that is ${order.posStatus}`, { reason: "INVALID_TRANSITION", status: order.posStatus, ...about(order) });
    }
};

/** Puts the cash of one locked order in the drawer of the session, and completes the order. */
const saveCollection = async (tx: DbTx, p: {
    session: PosSession; order: OrderRow; cents: number; note: string | null; cashierManId: string; key: string | null; hash: string; now: Date;
}): Promise<OrderRow> => {
    const { session, order, cents, note, now } = p;
    await tx.insert(orderPayments).values({
        id: uuidv4(), orderId: order.id, financialAccountId: session.financialAccountId, sessionId: session.id, amount: fromCents(cents),
        note, idempotencyKey: p.key, requestHash: p.hash, createdBy: p.cashierManId, createdAt: new Date(),
    });
    await postLedgerEntry(tx, {
        restaurantId: order.restaurantId, accountId: session.financialAccountId, cashierId: session.cashierId, sessionId: session.id, cents,
        type: "delivery_cash", referenceType: "order", referenceId: order.id, note, createdBy: p.cashierManId,
    });
    if (holdsDriver(order)) await addToDriver(tx, order.deliveryManId!, -1);
    const changes: Partial<OrderRow> = {
        posStatus: "completed", status: "delivered", shippingStatus: "delivered", statusChangedAt: now, deliveredAt: order.deliveredAt ?? now,
        posPaymentStatus: cents === toCents(order.totalAmount) ? "paid" : "partial", paymentStatus: "paid",
        isCashCollected: true, cashCollectedAt: now, cashCollectedBy: p.cashierManId,
    };
    await updatePosOrder(tx, order.id, changes);
    return { ...order, ...changes };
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
    if (await isRepeatedKey(db, key, hash)) return answer(200);
    const sessionId = await pickSession(req, cashier);

    const saved = await runPosTx(async (tx) => {
        const session = await lockSession(tx, sessionId, cashier.branchId);
        const order = await lockPosOrder(tx, cashier.branchId, orderId);
        if (await isRepeatedKey(tx, key, hash)) return null;
        assertCollectable(order);
        const total = toCents(order.totalAmount);
        const cents = asked ?? total;
        if (cents > total) throw unprocessable("This is more than the order total", "PAYMENT_EXCEEDS_BALANCE", { totalAmount: order.totalAmount });
        if (cents < total && !note) {
            throw unprocessable(`The order total is ${order.totalAmount}. Write a note to accept less`, "AMOUNT_MISMATCH", { totalAmount: order.totalAmount });
        }

        await lockPosAccounts(tx, session, [session.financialAccountId]);
        return saveCollection(tx, { session, order, cents, note: note || null, cashierManId: cashier.id, key, hash, now: new Date() });
    }).catch((err) => { throw sameKeyError(err); });
    if (saved) notifyPosOrder(saved);
    return answer(saved ? 201 : 200);
};

// GET /delivery-men/collect-cash?deliveryManId=&status=pending|collected
// طلبات الكاش (الدفع عند الاستلام) مجمعة لكل سائق. الطلب المدفوع فيزا لا يظهر هنا
export const getDriverCash = async (req: Request, res: Response) => {
    const { branchId } = getCashier(res);
    const { deliveryManId } = req.query as Record<string, string | undefined>;
    const collected = req.query.status === "collected";
    const rows = await db.select({
        id: orders.id, orderNumber: orders.orderNumber, dailyOrderNumber: orders.dailyOrderNumber, status: posOrderDetails.posStatus,
        paymentStatus: posOrderDetails.posPaymentStatus, totalAmount: orders.totalAmount, createdAt: orders.createdAt, deliveredAt: orders.deliveredAt,
        cashCollectedAt: orders.cashCollectedAt, customerName: users.name, customerPhone: users.phone,
        driverId: deliveryMen.id, driverName: deliveryMen.name, driverPhone: deliveryMen.phone, driverImage: deliveryMen.image,
        collectedAmount: sql<string | null>`(SELECT SUM(${orderPayments.amount}) FROM ${orderPayments} WHERE ${orderPayments.orderId} = ${orders.id})`,
    }).from(orders)
        .innerJoin(posOrderDetails, posDetailsJoin)
        .innerJoin(deliveryMen, eq(deliveryMen.id, orders.deliveryManId))
        .leftJoin(users, eq(users.id, orders.userId))
        .where(and(
            eq(orders.branchId, branchId), eq(orders.orderType, "delivery"),
            deliveryManId ? eq(orders.deliveryManId, deliveryManId) : undefined,
            collected
                ? eq(orders.isCashCollected, true)
                : and(eq(posOrderDetails.posPaymentStatus, "unpaid"), inArray(posOrderDetails.posStatus, ["out_for_delivery", "delivered"])),
        ))
        .orderBy(collected ? desc(orders.cashCollectedAt) : asc(orders.createdAt))
        .limit(collected ? MAX_COLLECTED : MAX_PENDING);

    const sum = (list: typeof rows) => fromCents(list.reduce((t, r) => t + toCents((collected ? r.collectedAmount : r.totalAmount) ?? "0"), 0));
    const totals = (list: typeof rows) => {
        const delivered = list.filter((r) => r.status === "delivered"), onTheWay = list.filter((r) => r.status === "out_for_delivery");
        return collected
            ? { ordersCount: list.length, collectedCash: sum(list) }
            // cashOnHand: سلّم الطلب والكاش معه. onTheWay: لم يسلّم بعد
            : { ordersCount: list.length, cashOnHand: sum(delivered), onTheWayCash: sum(onTheWay), totalCash: sum(list) };
    };
    const byDriver = new Map<string, typeof rows>();
    for (const r of rows) byDriver.set(r.driverId, [...(byDriver.get(r.driverId) ?? []), r]);
    return SuccessResponse(res, {
        message: "Driver cash fetched successfully",
        data: {
            summary: totals(rows),
            deliveryMen: [...byDriver.values()].map((list) => ({
                id: list[0].driverId, name: list[0].driverName, phone: list[0].driverPhone, image: list[0].driverImage, ...totals(list),
                orders: list.map(({ driverId: _i, driverName: _n, driverPhone: _p, driverImage: _m, ...o }) => o),
            })),
        },
    });
};

// POST /delivery-men/collect-cash  { deliveryManId, orderIds, note? }
// السائق يسلّم كاش كذا طلب مرة واحدة: يدخل حساب الكاش الخاص بدرج الجلسة، وكل طلب يبقى paid و completed. كلها أو ولا واحد
export const collectDriverCash = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    const key = readIdempotencyKey(req, cashier);
    const { deliveryManId, note } = req.body;
    const orderIds: string[] = [...req.body.orderIds].sort();
    const hash = hashRequest({ driverCash: deliveryManId, orderIds, note: note || null });

    const answer = async (status: number) => {
        const rows = await db.select({
            id: orders.id, orderNumber: orders.orderNumber, dailyOrderNumber: orders.dailyOrderNumber, amount: orderPayments.amount,
            status: posOrderDetails.posStatus, paymentStatus: posOrderDetails.posPaymentStatus, cashCollectedAt: orders.cashCollectedAt,
            accountId: FinancialAccounts.id, accountName: FinancialAccounts.name, accountType: FinancialAccounts.type,
        }).from(orderPayments)
            .innerJoin(orders, eq(orders.id, orderPayments.orderId)).innerJoin(posOrderDetails, posDetailsJoin)
            .innerJoin(FinancialAccounts, eq(FinancialAccounts.id, orderPayments.financialAccountId))
            .where(and(inArray(orderPayments.orderId, orderIds), eq(orderPayments.requestHash, hash))).orderBy(asc(orders.createdAt));
        return SuccessResponse(res, {
            message: status === 201 ? "Cash collected" : "Cash already collected",
            data: {
                deliveryManId, ordersCount: rows.length, amount: fromCents(rows.reduce((t, r) => t + toCents(r.amount), 0)),
                financialAccount: { id: rows[0].accountId, name: rows[0].accountName, type: rows[0].accountType },
                orders: rows.map(({ accountId: _i, accountName: _n, accountType: _t, ...o }) => o),
            },
        }, status);
    };
    if (await isRepeatedKey(db, key, hash)) return answer(200);
    const sessionId = await pickSession(req, cashier);

    const saved = await runPosTx(async (tx) => {
        const session = await lockSession(tx, sessionId, cashier.branchId);
        const list = await lockOrders(tx, cashier.branchId, orderIds);
        if (await isRepeatedKey(tx, key, hash)) return null;
        for (const order of list) {
            if (order.deliveryManId !== deliveryManId) {
                throw new ConflictError(`Order ${order.orderNumber} is not with this driver`, { reason: "WRONG_DRIVER", ...about(order) });
            }
            assertCollectable(order);
        }
        await lockPosAccounts(tx, session, [session.financialAccountId]);
        const now = new Date(), done: OrderRow[] = [];
        for (const [i, order] of list.entries()) {
            done.push(await saveCollection(tx, {
                session, order, cents: toCents(order.totalAmount), note: note || null, cashierManId: cashier.id, key: i === 0 ? key : null, hash, now,
            }));
        }
        return done;
    }).catch((err) => { throw sameKeyError(err); });
    saved?.forEach(notifyPosOrder);
    return answer(saved ? 201 : 200);
};
