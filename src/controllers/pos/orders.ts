import { Request, Response } from "express";
import { and, count, desc, eq, gte, inArray, isNotNull, isNull, like, lte, or, sql } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "../../models/connection";
import { hallTables, orderItems, orderPayments, orderRefunds, orders, posOrderDetails, POS_ORDER_STATUSES, selectReasons, users } from "../../models/schema";
import { BadRequest, ConflictError, NotFound } from "../../Errors";
import { SuccessResponse } from "../../utils/response";
import { parseFilterDate } from "../../utils/filterDate";
import { assertCashierPermission, getCashier } from "../../middlewares/cashierAuth";
import { postLedgerEntry, type DbTx } from "../../helpers/financialLedger.helper";
import { extractLang } from "../../helpers/localization.helper";
import { fromCents, toCents } from "../../helpers/money.helper";
import { excludeUnpaidVisaOrders, VALID_ORDER_STATUSES } from "../../helpers/order.helper";
import {
    buildKitchenJob, buildOrderJobs, findBranchOrder, hashRequest, keyConflict, lockPosAccounts, lockPosOrder, lockSession, notifyPosOrder, orderPaymentStatus,
    orderStatus, pickSession, presentOrder, readIdempotencyKey, type OrderRow,
} from "../../helpers/posOrder.helper";
import { dropUnpaidChecks, logOrderEvent, notifyDineIn, setOccupied } from "../../helpers/posDineIn.helper";
import { addToDriver, holdsDriver, moveDelivery } from "../../helpers/posDelivery.helper";
import { runPosTx } from "../../helpers/posSession.helper";
import { posDetailsJoin, posOrderColumns, updatePosOrder } from "../../helpers/posOrderDetails.helper";

type PosStatus = (typeof POS_ORDER_STATUSES)[number];
type NextStatus = "preparing" | "ready" | "out_for_delivery" | "delivered" | "completed";

/** Cancelling and collecting the driver's cash have their own endpoints. */
const NEXT: Partial<Record<PosStatus, NextStatus>> = { accepted: "preparing", preparing: "ready", ready: "completed" };
const NEXT_DELIVERY: typeof NEXT = { ...NEXT, ready: "out_for_delivery", out_for_delivery: "delivered" };
const nextStatus = (o: OrderRow) => (o.orderType === "delivery" ? NEXT_DELIVERY : NEXT)[o.posStatus!] ?? null;
/** What the admin panel and reports see in `orders.status`. */
const ONLINE_STATUS = { preparing: "preparing", ready: "preparing", completed: "delivered" } as const;

const notify = (order: OrderRow, changes: Partial<OrderRow> = {}) => notifyPosOrder({ ...order, ...changes });

// GET /orders
export const getOrders = async (req: Request, res: Response) => {
    const { branchId } = getCashier(res);
    const q = req.query as Record<string, string | undefined>;
    const page = Math.max(1, Number(q.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(q.limit) || 20));
    const search = q.search?.trim();

    const statuses = (q.status ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const pos = POS_ORDER_STATUSES.filter((s) => statuses.includes(s));
    const online = VALID_ORDER_STATUSES.filter((s) => statuses.includes(s));
    const unknown = statuses.find((s) => !(pos as string[]).includes(s) && !(online as string[]).includes(s));
    if (unknown) throw new BadRequest(`Unknown status "${unknown}"`);

    const where = and(
        eq(orders.branchId, branchId),
        excludeUnpaidVisaOrders(),
        statuses.length ? or(
            pos.length ? inArray(posOrderDetails.posStatus, pos) : undefined,
            online.length ? and(isNull(posOrderDetails.posStatus), inArray(orders.status, online)) : undefined,
        ) : undefined,
        q.source === "pos" ? isNotNull(posOrderDetails.posStatus) : q.source === "online" ? isNull(posOrderDetails.posStatus) : undefined,
        q.orderType ? eq(orders.orderType, q.orderType as "takeaway") : undefined,
        q.sessionId ? eq(posOrderDetails.posSessionId, q.sessionId) : undefined,
        q.groupModuleId ? eq(posOrderDetails.groupModuleId, q.groupModuleId) : undefined,
        q.deliveryManId ? eq(orders.deliveryManId, q.deliveryManId) : undefined,
        q.tableId ? eq(posOrderDetails.tableId, q.tableId) : undefined,
        q.paymentStatus ? eq(posOrderDetails.posPaymentStatus, q.paymentStatus as "paid") : undefined,
        q.from ? gte(orders.createdAt, parseFilterDate(q.from, "start")) : undefined,
        q.to ? lte(orders.createdAt, parseFilterDate(q.to, "end")) : undefined,
        search ? or(
            like(orders.orderNumber, `%${search}%`), like(users.phone, `%${search}%`),
            /^#?\d{1,6}$/.test(search) ? eq(orders.dailyOrderNumber, Number(search.replace("#", ""))) : undefined,
        ) : undefined,
    );
    const [[{ n }], rows] = await Promise.all([
        db.select({ n: count() }).from(orders).leftJoin(posOrderDetails, posDetailsJoin)
            .leftJoin(users, eq(users.id, orders.userId)).where(where),
        db.select({ order: posOrderColumns, customerName: users.name, tableNumber: hallTables.tblNumber }).from(orders).leftJoin(posOrderDetails, posDetailsJoin)
            .leftJoin(users, eq(users.id, orders.userId)).leftJoin(hallTables, eq(hallTables.id, posOrderDetails.tableId)).where(where)
            .orderBy(desc(orders.createdAt), desc(orders.id)).limit(limit).offset((page - 1) * limit),
    ]);
    return SuccessResponse(res, {
        message: "Orders fetched successfully",
        data: rows.map(({ order, customerName, tableNumber }) => ({
            id: order.id, orderNumber: order.orderNumber, dailyOrderNumber: order.dailyOrderNumber, orderType: order.orderType,
            orderSource: order.orderSource, status: orderStatus(order), paymentStatus: orderPaymentStatus(order),
            groupModuleId: order.groupModuleId, deliveryManId: order.deliveryManId,
            tableId: order.tableId, tableNumber, guests: order.guests, totalAmount: order.totalAmount, customerName: customerName ?? null, createdAt: order.createdAt,
        })),
        pagination: { page, limit, totalItems: n, totalPages: Math.ceil(n / limit) },
    });
};

// GET /orders/:id
export const getOrder = async (req: Request, res: Response) => {
    const order = await findBranchOrder(getCashier(res).branchId, req.params.id);
    return SuccessResponse(res, { message: "Order fetched successfully", data: await presentOrder(db, order, extractLang(req)) });
};

// GET /orders/:id/print?type=receipt|kitchen|void
export const printOrder = async (req: Request, res: Response) => {
    const order = await findBranchOrder(getCashier(res).branchId, req.params.id);
    const type = (req.query.type as "receipt" | "kitchen" | "void" | undefined) ?? "receipt";
    if (type === "void" && order.status !== "cancelled") throw new ConflictError("This order is not cancelled", { reason: "INVALID_TRANSITION" });
    const view = await presentOrder(db, order, extractLang(req));
    if (type === "kitchen" && view.dineIn) {
        // ورقة لكل جولة، بالكمية الباقية بعد الإلغاء
        const sent = view.items.filter((i) => i.round && i.quantity > 0 && (!req.query.round || i.round === Number(req.query.round)));
        const rounds = [...new Set(sent.map((i) => i.round!))];
        if (!rounds.length) throw new NotFound("Nothing was sent to the kitchen in this round");
        const printJobs = await Promise.all(rounds.map((round) => buildKitchenJob(db, order, view, sent.filter((i) => i.round === round), { round })));
        return SuccessResponse(res, { message: "Ready to print", data: { printJobs } });
    }
    return SuccessResponse(res, { message: "Ready to print", data: { printJobs: await buildOrderJobs(db, order, view, [type]) } });
};

// PATCH /orders/:id/status  { status }
export const changeStatus = async (req: Request, res: Response) => {
    const { branchId } = getCashier(res);
    const status = req.body.status as NextStatus;
    const { order, changes } = await runPosTx(async (tx) => {
        const order = await lockPosOrder(tx, branchId, req.params.id);
        if (nextStatus(order) !== status) {
            throw new ConflictError(`An order that is ${order.posStatus} can't become ${status}`, {
                reason: "INVALID_TRANSITION", status: order.posStatus, next: nextStatus(order),
            });
        }
        if (status === "out_for_delivery" || status === "delivered") {
            return { order, changes: await moveDelivery(tx, order, status, [order.posStatus!]) };
        }
        if (status === "completed" && !["paid", "due", "partially_refunded"].includes(order.posPaymentStatus!)) {
            throw new ConflictError("This order is not paid", { reason: "NOT_PAID" });
        }
        const now = new Date();
        const changes = {
            posStatus: status, status: ONLINE_STATUS[status], statusChangedAt: now, ...(status === "completed" ? { deliveredAt: now } : {}),
        };
        await updatePosOrder(tx, order.id, changes);
        return { order, changes };
    });
    notify(order, changes);
    return SuccessResponse(res, { message: "Order status changed", data: { id: order.id, status: changes.posStatus } });
};

const paidAndRefunded = async (tx: DbTx, orderId: string) => {
    const total = sql<string>`COALESCE(SUM(amount), 0)`;
    const [[p], [r]] = [
        await tx.select({ total }).from(orderPayments).where(eq(orderPayments.orderId, orderId)),
        await tx.select({ total }).from(orderRefunds).where(eq(orderRefunds.orderId, orderId)),
    ];
    return { paid: toCents(p.total), refunded: toCents(r.total) };
};

const wasSent = async (tx: DbTx, orderId: string) => {
    const [row] = await tx.select({ id: orderItems.id }).from(orderItems)
        .where(and(eq(orderItems.orderId, orderId), isNotNull(orderItems.sentAt))).limit(1);
    return !!row;
};

// POST /orders/:id/cancel  { reasonId?, reason? }
export const cancelOrder = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    const { branchId } = cashier;
    const { reasonId, reason } = req.body;
    let text: string = reason || "";
    if (reasonId) {
        const [found] = await db.select().from(selectReasons)
            .where(and(eq(selectReasons.id, reasonId), eq(selectReasons.type, "restaurant"))).limit(1);
        if (!found) throw new BadRequest("Cancel reason not found");
        text ||= found.name;
    }

    const { order, changes, refundDue } = await runPosTx(async (tx) => {
        const order = await lockPosOrder(tx, branchId, req.params.id);
        const isDineIn = order.orderType === "dine_in";
        // طاولة فُتحت بالخطأ ولم يصل شيء للمطبخ: أي كاشير يقدر يقفلها
        if (!isDineIn || order.posPaymentStatus !== "unpaid" || await wasSent(tx, order.id)) assertCashierPermission(cashier, "pos.order.cancel");
        // التوصيل يمكن إلغاؤه حتى يستلم العميل، مثلاً لو رفض الطلب
        const until = isDineIn ? ["open", "billing"] : order.orderType === "delivery" ? ["accepted", "preparing", "ready", "out_for_delivery"] : ["accepted", "preparing"];
        if (!until.includes(order.posStatus!)) {
            throw new ConflictError(`An order that is ${order.posStatus} can't be cancelled`, { reason: "INVALID_TRANSITION", status: order.posStatus });
        }
        const { paid, refunded } = await paidAndRefunded(tx, order.id);
        const now = new Date();
        const changes = {
            posStatus: "cancelled" as const, status: "cancelled" as const, statusChangedAt: now, cancelledAt: now,
            cancelReasonId: reasonId || null, cancelReason: text, cancelReasonType: "restaurant" as const,
            // المنصة لن تدفع طلباً ملغياً
            ...(order.isPlatformDue ? { posPaymentStatus: "unpaid" as const } : {}),
            ...(holdsDriver(order) ? { shippingStatus: "pending_dispatch" as const } : {}),
        };
        if (holdsDriver(order)) await addToDriver(tx, order.deliveryManId!, -1);
        await updatePosOrder(tx, order.id, changes);
        if (isDineIn) {
            await dropUnpaidChecks(tx, order.id);
            await setOccupied(tx, order.tableId, false);
            await logOrderEvent(tx, order.id, "cancel", cashier.id, { reason: text, totalAmount: order.totalAmount });
        }
        return { order, changes, refundDue: paid - refunded };
    });
    const now = await findBranchOrder(branchId, order.id);
    if (order.orderType === "dine_in") notifyDineIn(now);
    else notify(order, changes);
    const view = await presentOrder(db, now, extractLang(req));
    // المطبخ لم يستلم شيئاً، فلا ورقة إلغاء
    const printJobs = view.dineIn && !view.items.some((i) => i.sentAt && i.quantity > 0) ? [] : await buildOrderJobs(db, now, view, ["void"]);
    return SuccessResponse(res, {
        message: refundDue ? "Order cancelled. Return the money with a refund" : "Order cancelled",
        data: { id: order.id, status: "cancelled", refundDue: fromCents(refundDue), printJobs },
    });
};

// POST /orders/:id/refund  { items?, financialAccountId, reason }
export const refundOrder = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    const key = readIdempotencyKey(req, cashier);
    const { financialAccountId, reason } = req.body;
    const asked = req.body.items as { orderItemId: string; quantity: number }[] | undefined;
    const { id: orderId } = await findBranchOrder(cashier.branchId, req.params.id);
    const hash = hashRequest({ orderId, financialAccountId, reason, items: asked ?? null });

    const answer = async (refund: { id: string; amount: string }, status: number) => {
        const order = await findBranchOrder(cashier.branchId, orderId);
        return SuccessResponse(res, {
            message: status === 201 ? "Refund saved" : "Refund already saved",
            data: { refundId: refund.id, amount: refund.amount, status: orderStatus(order), paymentStatus: orderPaymentStatus(order) },
        }, status);
    };
    const findRefund = async (conn: DbTx | typeof db) => {
        const [row] = await conn.select().from(orderRefunds).where(eq(orderRefunds.idempotencyKey, key)).limit(1);
        if (row && row.requestHash !== hash) throw keyConflict();
        return row;
    };
    const repeated = await findRefund(db);
    if (repeated) return answer(repeated, 200);
    const sessionId = await pickSession(req, cashier);

    const result = await runPosTx(async (tx) => {
        const session = await lockSession(tx, sessionId, cashier.branchId);
        const order = await lockPosOrder(tx, cashier.branchId, orderId);
        const again = await findRefund(tx);
        if (again) return { refund: again, created: false as const };

        const { paid, refunded } = await paidAndRefunded(tx, order.id);
        if (!paid) throw new ConflictError("No money was taken for this order", { reason: "NOT_PAID" });
        if (paid === refunded) throw new ConflictError("This order is already refunded", { reason: "ALREADY_REFUNDED" });
        if (!["completed", "cancelled"].includes(order.posStatus!)) {
            throw new ConflictError("Complete or cancel the order before a refund", { reason: "INVALID_TRANSITION", status: order.posStatus });
        }

        const rows = await tx.select().from(orderItems).where(eq(orderItems.orderId, order.id)).for("update");
        const left = new Map(rows.map((r) => [r.id, r.quantity - r.refundedQuantity]));
        const quantities = new Map<string, number>();
        for (const i of asked ?? rows.map((r) => ({ orderItemId: r.id, quantity: left.get(r.id)! })).filter((i) => i.quantity > 0)) {
            quantities.set(i.orderItemId, (quantities.get(i.orderItemId) ?? 0) + i.quantity);
        }
        for (const [id, quantity] of quantities) {
            if (!left.has(id)) throw new BadRequest(`Item ${id} is not in this order`);
            if (quantity > left.get(id)!) {
                throw new ConflictError("More than the quantity that can still be refunded", { reason: "REFUND_QUANTITY", orderItemId: id, available: left.get(id) });
            }
        }

        // نصيب الصنف من المدفوع بعد الخصم والضريبة. آخر جزء يأخذ الباقي كله فلا يضيع قرش
        const all = rows.every((r) => (quantities.get(r.id) ?? 0) === left.get(r.id));
        const subtotal = toCents(order.subtotal);
        const share = rows.reduce((t, r) => t + (r.quantity ? (toCents(r.totalPrice) * (quantities.get(r.id) ?? 0)) / r.quantity : 0), 0);
        // رسوم التوصيل ترجع فقط مع آخر صنف، لا مع جزء من الطلب
        const forItems = Math.max(0, paid - toCents(order.deliveryFee ?? "0"));
        const cents = all ? paid - refunded : Math.min(paid - refunded, subtotal ? Math.round((share * forItems) / subtotal) : 0);
        if (cents <= 0) throw new ConflictError("There is nothing to refund for these items", { reason: "ALREADY_REFUNDED" });

        const account = (await lockPosAccounts(tx, session, [financialAccountId])).get(financialAccountId)!;
        const refund = { id: uuidv4(), amount: fromCents(cents) };
        await postLedgerEntry(tx, {
            restaurantId: order.restaurantId, accountId: account.id, cashierId: session.cashierId, sessionId: session.id, cents: -cents,
            type: "refund", referenceType: "order", referenceId: order.id, note: reason, createdBy: cashier.id,
            requireFunds: account.type === "cash",
        });
        await tx.insert(orderRefunds).values({
            ...refund, orderId: order.id, financialAccountId: account.id, sessionId: session.id, reason, idempotencyKey: key, requestHash: hash,
            items: [...quantities].map(([orderItemId, quantity]) => ({ orderItemId, quantity })), createdBy: cashier.id,
        });
        for (const [id, quantity] of quantities) {
            await tx.update(orderItems).set({ refundedQuantity: sql`${orderItems.refundedQuantity} + ${quantity}` }).where(eq(orderItems.id, id));
        }
        const full = refunded + cents === paid;
        const changes: Partial<OrderRow> = {
            posPaymentStatus: full ? "refunded" : "partially_refunded",
            ...(full && order.posStatus === "completed" ? { posStatus: "refunded", status: "refund", statusChangedAt: new Date() } : {}),
        };
        await updatePosOrder(tx, order.id, changes);
        return { refund, created: true as const, order, changes };
    }).catch((err: any) => {
        const cause = err?.cause ?? err;
        throw cause?.code === "ER_DUP_ENTRY" && /order_refunds_key/.test(cause.sqlMessage ?? "") ? keyConflict() : err;
    });
    if (result.created) notify(result.order, result.changes);
    return answer(result.refund, result.created ? 201 : 200);
};
