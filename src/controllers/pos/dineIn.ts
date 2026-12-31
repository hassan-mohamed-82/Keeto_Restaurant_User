import { Request, Response } from "express";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "../../models/connection";
import {
    branches, captainOrders, food, halls, hallTables, orderChecks, orderItems, orderPayments, orders, posOrderDetails, restaurantSettings, users,
} from "../../models/schema";
import { BadRequest, ConflictError, NotFound } from "../../Errors";
import { SuccessResponse } from "../../utils/response";
import { getCashier } from "../../middlewares/cashierAuth";
import type { DbTx } from "../../helpers/financialLedger.helper";
import { getNextDailyOrderNumber } from "../../helpers/getNextDailyOrderNumber";
import { extractLang, getLocalizedName, parseJsonArray } from "../../helpers/localization.helper";
import { fromCents, toCents } from "../../helpers/money.helper";
import { loadPosModule } from "../../helpers/posCatalog.helper";
import { assertNotBlocked, findCustomer } from "../../helpers/posDelivery.helper";
import {
    assertNothingUnsent, badItem, completeDineIn, dropUnpaidChecks, loadChecks, loadItems, lockDineIn, lockFreeTable, logOrderEvent, notifyDineIn,
    notifyTable, ON_TABLE, paidCents, paidQuantities, recalculate, setOccupied,
} from "../../helpers/posDineIn.helper";
import {
    addOrderItems, branchSnapshotOf, buildBillJob, buildKitchenJob, buildOrderJobs, countDiscountUse, findBranchOrder, hashRequest, insertOrderItems, joinSameLines, keyConflict,
    loadMergedTables, lockPosOrder, lockSession, newLineInput, notifyPosOrder, orderPaymentStatus, orderStatus, parsePayments, pickSession, presentCheck, presentOrder,
    readIdempotencyKey, requireOpenSession, savePayments, type OrderRow,
} from "../../helpers/posOrder.helper";
import { pricePosCart, unprocessable } from "../../helpers/posPricing.helper";
import { runPosTx } from "../../helpers/posSession.helper";
import { notifyPosBranch } from "../../services/socket/socketService";
import { SOCKET_EVENTS } from "../../services/socket/socketEvents";
import { presentFloor, presentTableLayout } from "../../helpers/hallLayout.helper";
import { insertPosOrder, posDetailsJoin, posOrderColumns, updatePosOrder } from "../../helpers/posOrderDetails.helper";

/** Tables T2 and T10 in the order people read them. */
const byNumber = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

// GET /tables?hallId=
export const getTables = async (req: Request, res: Response) => {
    const { branchId } = getCashier(res);
    const lang = extractLang(req);
    const hallId = req.query.hallId as string | undefined;
    const rows = await db.select({ hall: halls, table: hallTables }).from(halls).innerJoin(hallTables, eq(hallTables.hallId, halls.id))
        .where(and(eq(halls.branchId, branchId), hallId ? eq(halls.id, hallId) : undefined)).orderBy(asc(halls.createdAt), asc(halls.id));
    // طلبات الفرع كله: الطاولة المدموجة قد يكون طلبها في صالة أخرى
    const open = rows.length ? await db.select({
        order: posOrderColumns, captain: captainOrders.name, customer: users.name,
        table: { id: hallTables.id, number: hallTables.tblNumber, hallId: hallTables.hallId },
    }).from(orders)
        .innerJoin(posOrderDetails, posDetailsJoin).innerJoin(hallTables, eq(hallTables.id, posOrderDetails.tableId))
        .leftJoin(captainOrders, eq(captainOrders.id, posOrderDetails.captainId)).leftJoin(users, eq(users.id, orders.userId))
        .where(and(eq(orders.branchId, branchId), inArray(posOrderDetails.posStatus, [...ON_TABLE]))) : [];
    // كل طلب ومعه طاولاته: الأساسية ثم المدموجة معها
    const groups = new Map(open.map((o) => [o.order.id, { ...o, tables: [o.table] }]));
    for (const { orderId, id, number, hallId } of await loadMergedTables(db, [...groups.keys()])) groups.get(orderId!)!.tables.push({ id, number, hallId });
    const byTable = new Map([...groups.values()].flatMap((g) => g.tables.slice(1).map((t) => [t.id, g] as const)));
    for (const g of groups.values()) byTable.set(g.table.id, g);

    const result = new Map<string, { id: string; name: string; layout: ReturnType<typeof presentFloor>; tables: object[] }>();
    for (const { hall, table } of rows.sort((a, b) => (a.hall.id === b.hall.id ? byNumber(a.table.tblNumber, b.table.tblNumber) : 0))) {
        const found = byTable.get(table.id);
        // طاولة مقفولة لا تظهر، إلا لو عليها طلب
        if (!found && (!table.status || !hall.status)) continue;
        if (!result.has(hall.id)) result.set(hall.id, { id: hall.id, name: getLocalizedName(hall, lang), layout: presentFloor(hall), tables: [] });
        result.get(hall.id)!.tables.push({
            id: table.id, number: table.tblNumber, capacity: table.capacity,
            // مكانها على رسمة الصالة، أو null لو لم توضع عليها
            layout: presentTableLayout(table),
            // reserved = marked by the admin, without an order. It can still be opened
            state: found ? (found.order.posStatus === "billing" ? "billing" : "occupied") : table.occupied ? "reserved" : "free",
            // الطاولات التي تدفع معها حساباً واحداً، وأيها عليها الطلب نفسه
            isMerged: !!found && found.tables.length > 1,
            isMainTable: found && found.tables.length > 1 ? found.table.id === table.id : null,
            mergedWith: found ? found.tables.filter((t) => t.id !== table.id) : [],
            order: found ? {
                id: found.order.id, orderNumber: found.order.orderNumber, dailyOrderNumber: found.order.dailyOrderNumber, guests: found.order.guests,
                openedAt: found.order.createdAt, totalAmount: found.order.totalAmount, paymentStatus: found.order.posPaymentStatus,
                captainName: found.captain, customerName: found.customer,
            } : null,
        });
    }
    return SuccessResponse(res, { message: "Tables fetched successfully", data: { halls: [...result.values()] } });
};

const view = async (req: Request, order: OrderRow) => presentOrder(db, order, extractLang(req));
const totalsOf = (o: OrderRow) => ({
    subtotal: o.subtotal, discountAmount: o.discountAmount ?? "0.00", serviceCharge: o.serviceCharge ?? "0.00", taxAmount: o.taxAmount, includedTaxAmount: o.includedTaxAmount, totalAmount: o.totalAmount,
});

// POST /orders  { tableId, guests, captainId?, customerId?, note?, items? }
export const openTable = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    const { restaurantId, branchId } = cashier;
    const key = readIdempotencyKey(req, cashier);
    const { tableId, guests, captainId, customerId, note, items } = req.body;
    const hash = hashRequest(req.body);
    const findByKey = async (conn: DbTx | typeof db) => {
        const [order] = await conn.select(posOrderColumns).from(orders).innerJoin(posOrderDetails, posDetailsJoin).where(eq(orders.idempotencyKey, key)).limit(1);
        if (order && order.posRequestHash !== hash) throw keyConflict();
        return order;
    };
    const repeated = await findByKey(db);
    if (repeated) return SuccessResponse(res, { message: "Table already opened", data: await view(req, repeated) });

    const sessionId = await pickSession(req, cashier);
    await loadPosModule(restaurantId, branchId, "dine_in");
    const captain = captainId ? (await db.select().from(captainOrders)
        .where(and(eq(captainOrders.id, captainId), eq(captainOrders.branchId, branchId), eq(captainOrders.status, true))).limit(1))[0] : null;
    if (captainId && !captain) throw new NotFound("Captain not found in your branch");
    if (customerId) await assertNotBlocked(db, restaurantId, await findCustomer(db, restaurantId, customerId));
    const [priced, [settings], [branch]] = await Promise.all([
        pricePosCart({ restaurantId, branchId, orderType: "dine_in", platform: null, couponCode: null, lines: joinSameLines(items.map(newLineInput)) }),
        db.select().from(restaurantSettings).where(eq(restaurantSettings.restaurantId, restaurantId)).limit(1),
        db.select().from(branches).where(eq(branches.id, branchId)).limit(1),
    ]);

    const orderId = uuidv4();
    const { order, created } = await runPosTx(async (tx) => {
        const session = await lockSession(tx, sessionId, branchId);
        const again = await findByKey(tx);
        if (again) return { order: again, created: false };
        const { table } = await lockFreeTable(tx, branchId, tableId);
        const captainHalls = parseJsonArray(captain?.hallIds);
        if (captainHalls.length && !captainHalls.includes(table.hallId)) throw new BadRequest(`${captain!.name} doesn't work in this hall`);

        const now = new Date();
        await insertPosOrder(tx, {
            id: orderId, orderNumber: `POS-${orderId.replace(/-/g, "").slice(0, 12).toUpperCase()}`, idempotencyKey: key,
            userId: customerId || null, restaurantId, branchId, orderSource: "pos", orderType: "dine_in",
            note: note || null,
            subtotal: fromCents(priced.subtotal), taxAmount: fromCents(priced.tax), includedTaxAmount: fromCents(priced.includedTax),
            taxDetails: priced.taxLines, totalAmount: fromCents(priced.total),
            status: "accepted", statusChangedAt: now,
            dailyOrderNumber: await getNextDailyOrderNumber(tx, restaurantId, settings, now, "pos"),
            durationOrderPreparing: settings?.maxDineInTime ?? 25, branchSnapshot: branchSnapshotOf(branch), createdAt: now,
        }, {
            posStatus: "open", posPaymentStatus: "unpaid", posSessionId: session.id, cashierManId: cashier.id,
            tableId, captainId: captain?.id ?? null, guests, posDiscountIds: priced.discountIds, posRequestHash: hash,
            serviceCharge: fromCents(priced.serviceCharge),
        });
        await insertOrderItems(tx, orderId, priced.lines);
        await countDiscountUse(tx, priced.discountIds);
        await setOccupied(tx, tableId, true);
        const [order] = await tx.select(posOrderColumns).from(orders).innerJoin(posOrderDetails, posDetailsJoin).where(eq(orders.id, orderId));
        return { order, created: true };
    }).catch((err: any) => {
        const cause = err?.cause ?? err;
        throw cause?.code === "ER_DUP_ENTRY" && /idempotency/i.test(cause.sqlMessage ?? "") ? keyConflict() : err;
    });
    if (created) {
        notifyPosBranch(branchId, SOCKET_EVENTS.POS_ORDER_CREATED, {
            id: order.id, orderNumber: order.orderNumber, dailyOrderNumber: order.dailyOrderNumber, orderType: "dine_in", source: "pos",
        });
        notifyTable(branchId, tableId, "occupied", order.id);
    }
    return SuccessResponse(res, { message: created ? "Table opened" : "Table already opened", data: await view(req, order) }, created ? 201 : 200);
};

// POST /orders/:id/items  { items }
export const addItems = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    await requireOpenSession(cashier);
    const { restaurantId, branchId } = cashier;
    const before = await findBranchOrder(branchId, req.params.id);
    const priced = await pricePosCart({
        restaurantId, branchId, orderType: "dine_in", platform: null, couponCode: null, lines: joinSameLines(req.body.items.map(newLineInput)),
        priorCents: toCents(before.subtotal),
    });
    const { order, ids } = await runPosTx(async (tx) => {
        const locked = await lockDineIn(tx, branchId, before.id);
        const ids = await addOrderItems(tx, locked.id, priced.lines);
        const counted = parseJsonArray(locked.posDiscountIds);
        const fresh = priced.discountIds.filter((id) => !counted.includes(id));
        if (fresh.length) {
            await countDiscountUse(tx, fresh);
            await updatePosOrder(tx, locked.id, { posDiscountIds: [...counted, ...fresh] });
        }
        return { order: await recalculate(tx, locked), ids };
    });
    notifyDineIn(order);
    return SuccessResponse(res, { message: "Items added", data: { addedItemIds: ids, ...totalsOf(order), order: await view(req, order) } }, 201);
};

const lockItem = async (tx: DbTx, orderId: string, itemId: string) => {
    const [item] = await tx.select().from(orderItems).where(and(eq(orderItems.id, itemId), eq(orderItems.orderId, orderId))).limit(1).for("update");
    if (!item) throw new NotFound("Item not found in this order");
    return item;
};
const priceOf = (item: typeof orderItems.$inferSelect, quantity: number) =>
    fromCents(Math.round((toCents(item.totalPrice) * quantity) / item.quantity));

// PATCH /orders/:id/items/:itemId  { quantity?, note? } — قبل الإرسال للمطبخ فقط. الكمية 0 تحذف الصنف
export const updateItem = async (req: Request, res: Response) => {
    const { branchId } = getCashier(res);
    const { quantity, note } = req.body;
    const order = await runPosTx(async (tx) => {
        const order = await lockDineIn(tx, branchId, req.params.id);
        const item = await lockItem(tx, order.id, req.params.itemId);
        if (item.sentAt) throw new ConflictError("This item is already in the kitchen. Void it instead", { reason: "ITEM_ALREADY_SENT" });
        if (quantity === 0) {
            await tx.delete(orderItems).where(eq(orderItems.id, item.id));
            return recalculate(tx, order);
        }
        const changes = {
            ...(note === undefined ? {} : { note: note || null }),
            ...(quantity === undefined ? {} : { quantity, totalPrice: priceOf(item, quantity) }),
        };
        if (quantity > item.quantity) {
            const [f] = await tx.select({ name: food.name, max: food.Maximum_Purchase }).from(food).where(eq(food.id, item.foodId));
            if (f?.max && quantity > f.max) throw unprocessable(`The maximum quantity of "${f.name}" is ${f.max}`, "FOOD_UNAVAILABLE", { itemId: item.id });
        }
        await tx.update(orderItems).set(changes).where(eq(orderItems.id, item.id));
        return quantity === undefined ? order : recalculate(tx, order);
    });
    notifyDineIn(order);
    return SuccessResponse(res, { message: quantity === 0 ? "Item removed" : "Item changed", data: await view(req, order) });
};

// POST /orders/:id/items/:itemId/void  { quantity?, reason }
export const voidItem = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    const { reason } = req.body;
    const { order, item, quantity } = await runPosTx(async (tx) => {
        let order = await lockDineIn(tx, cashier.branchId, req.params.id);
        const item = await lockItem(tx, order.id, req.params.itemId);
        if (!item.sentAt) throw new ConflictError("This item was not sent yet. Change or remove it", { reason: "ITEM_NOT_SENT" });
        // ما دُفع في فاتورة مقسمة لا يُلغى، بل يُسترد بعد إقفال الطلب
        const free = item.quantity - (paidQuantities(await loadChecks(tx, order.id)).get(item.id) ?? 0);
        const quantity: number = req.body.quantity ?? free;
        if (free <= 0) throw new ConflictError("This item is already voided or paid", { reason: "VOID_QUANTITY", available: 0 });
        if (quantity > free) throw new ConflictError("More than the quantity that can be voided", { reason: "VOID_QUANTITY", available: free });
        await tx.update(orderItems).set({
            quantity: item.quantity - quantity, totalPrice: priceOf(item, item.quantity - quantity), voidedQuantity: item.voidedQuantity + quantity,
        }).where(eq(orderItems.id, item.id));
        order = await recalculate(tx, order);

        const paid = await paidCents(tx, order.id), total = toCents(order.totalAmount);
        if (paid > total) {
            throw new ConflictError("The guests already paid for this. Close the order, then refund the item", { reason: "ALREADY_PAID", paidAmount: fromCents(paid) });
        }
        await logOrderEvent(tx, order.id, "void", cashier.id, { orderItemId: item.id, quantity, amount: fromCents(toCents(item.totalPrice) - toCents(priceOf(item, item.quantity - quantity))), reason });
        // الباقي كان ثمن الصنف الملغي فقط
        if (paid > 0 && paid === total && (await loadItems(tx, order.id)).every((i) => i.sentAt)) order = await completeDineIn(tx, order);
        return { order, item, quantity };
    });
    notifyDineIn(order);
    const data = await view(req, order);
    const line = data.items.find((i) => i.id === item.id)!;
    return SuccessResponse(res, {
        message: "Item voided",
        data: {
            id: item.id, voidedQuantity: line.voidedQuantity, quantity: line.quantity, status: orderStatus(order), ...totalsOf(order), balance: data.balance,
            printJobs: [await buildKitchenJob(db, order, data, [{ ...line, quantity }], { reason })],
        },
    });
};

// POST /orders/:id/move-table  { toTableId }
export const moveTable = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    const { toTableId } = req.body;
    const { order, from } = await runPosTx(async (tx) => {
        const order = await lockDineIn(tx, cashier.branchId, req.params.id);
        if (order.tableId === toTableId) return { order, from: null };
        await lockFreeTable(tx, cashier.branchId, toTableId, order.id);
        // الضيوف يحتفظون بباقي الطاولات المدموجة. ولو انتقلوا إلى واحدة منها تصبح هي الأساسية
        const merged = await loadMergedTables(tx, [order.id]);
        for (const t of merged) if (t.id === toTableId) await updatePosOrder(tx, t.sourceOrderId, { tableId: null });
        await updatePosOrder(tx, order.id, { tableId: toTableId });
        await setOccupied(tx, order.tableId, false);
        await setOccupied(tx, toTableId, true);
        await logOrderEvent(tx, order.id, "move_table", cashier.id, { from: order.tableId, to: toTableId });
        return { order: { ...order, tableId: toTableId as string }, from: order.tableId };
    });
    if (from) {
        notifyTable(cashier.branchId, from, "free", null);
        notifyDineIn(order);
    }
    const { dineIn } = await view(req, order);
    return SuccessResponse(res, { message: "Table changed", data: { id: order.id, tableId: order.tableId, table: dineIn!.table } });
};

// POST /orders/:id/release-table  { tableId } — الضيوف تركوا طاولة مدموجة، فتصبح فاضية قبل الدفع
export const releaseTable = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    const { tableId } = req.body;
    const order = await runPosTx(async (tx) => {
        const order = await lockDineIn(tx, cashier.branchId, req.params.id);
        const sources = (await loadMergedTables(tx, [order.id])).filter((t) => t.id === tableId);
        if (!sources.length) {
            throw new ConflictError(order.tableId === tableId ? "This is the main table of the order. Move the order to another table instead" : "This table is not merged with this order", {
                reason: "TABLE_NOT_MERGED",
            });
        }
        for (const s of sources) await updatePosOrder(tx, s.sourceOrderId, { tableId: null });
        await setOccupied(tx, tableId, false);
        await logOrderEvent(tx, order.id, "release_table", cashier.id, { tableId });
        return order;
    });
    notifyTable(cashier.branchId, tableId, "free", null);
    const { dineIn } = await view(req, order);
    return SuccessResponse(res, { message: "Table is free", data: { id: order.id, tableId, table: dineIn!.table, mergedTables: dineIn!.mergedTables } });
};

// POST /orders/:id/merge  { sourceOrderIds }
export const mergeOrders = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    const targetId = req.params.id;
    const sourceIds = [...new Set(req.body.sourceOrderIds as string[])];
    if (sourceIds.includes(targetId)) throw new BadRequest("An order can't be merged into itself");

    const { order, sources } = await runPosTx(async (tx) => {
        const locked = new Map<string, OrderRow>();
        // ترتيب ثابت، حتى لا ينتظر دمجان بعضهما
        for (const id of [targetId, ...sourceIds].sort()) locked.set(id, await lockDineIn(tx, cashier.branchId, id));
        const target = locked.get(targetId)!, sources = sourceIds.map((id) => locked.get(id)!);
        for (const s of sources) {
            if (await paidCents(tx, s.id)) {
                throw new ConflictError(`Order #${s.dailyOrderNumber} is partly paid. Merge the other order into it instead`, { reason: "ALREADY_PAID", orderId: s.id });
            }
        }
        const now = new Date();
        const guests = [target, ...sources].reduce((t, o) => t + (o.guests ?? 0), 0);
        const posDiscountIds = [...new Set([target, ...sources].flatMap((o) => parseJsonArray(o.posDiscountIds)))];
        await tx.update(orderItems).set({ orderId: target.id }).where(inArray(orderItems.orderId, sourceIds));
        const status = [target, ...sources].some((o) => o.status === "preparing") ? "preparing" as const : target.status;
        await updatePosOrder(tx, target.id, { guests, posDiscountIds, status });
        for (const s of sources) {
            await recalculate(tx, s);
            await updatePosOrder(tx, s.id, {
                posStatus: "merged", status: "cancelled", mergedIntoId: target.id, statusChangedAt: now, cancelledAt: now,
                cancelReason: `Merged into order #${target.dailyOrderNumber}`, cancelReasonType: "restaurant",
            });
        }
        // طاولات كانت مدموجة مع طلب منهم تنتقل معه. الطاولات تبقى محجوزة حتى يُقفل الطلب
        await tx.update(posOrderDetails).set({ mergedIntoId: target.id }).where(inArray(posOrderDetails.mergedIntoId, sourceIds));
        await logOrderEvent(tx, target.id, "merge", cashier.id, { sourceOrderIds: sourceIds });
        return { order: await recalculate(tx, { ...target, guests, posDiscountIds, status }), sources };
    });
    for (const s of sources) notifyPosOrder({ ...s, posStatus: "merged" });
    notifyDineIn(order);
    return SuccessResponse(res, { message: "Orders merged", data: { mergedOrderIds: sourceIds, ...(await view(req, order)) } });
};

// POST /orders/:id/print-check  { checkId? }
export const printBill = async (req: Request, res: Response) => {
    const { branchId } = getCashier(res);
    const order = await runPosTx(async (tx) => {
        const order = await lockPosOrder(tx, branchId, req.params.id);
        // الأنواع الأخرى تطبع فقط
        if (order.orderType !== "dine_in" || !["open", "billing"].includes(order.posStatus!)) return order;
        assertNothingUnsent(await loadItems(tx, order.id));
        await updatePosOrder(tx, order.id, { posStatus: "billing" });
        return { ...order, posStatus: "billing" as const };
    });
    if (order.status === "cancelled") throw new ConflictError("This order is cancelled", { reason: "INVALID_TRANSITION", status: order.posStatus });
    const data = await view(req, order);
    const all = data.dineIn?.checks ?? [];
    const { checkId } = req.body;
    if (checkId && !all.some((c) => c.id === checkId)) throw new NotFound("Check not found");
    // فاتورة مقسمة: ورقة لكل جزء لم يُدفع
    const checks = checkId ? all.filter((c) => c.id === checkId) : all.filter((c) => c.status === "unpaid");
    const printJobs = checks.length
        ? await Promise.all(checks.map((c) => buildBillJob(db, order, data, c))) : [await buildBillJob(db, order, data)];
    if (order.posStatus === "billing") notifyDineIn(order);
    return SuccessResponse(res, { message: "Check ready to print", data: { id: order.id, status: orderStatus(order), printJobs } });
};

/** Splits cents by weight without losing any: the last part takes what is left. */
const shareOut = (cents: number, weights: number[]) => {
    const sum = weights.reduce((t, w) => t + w, 0);
    let seen = 0, given = 0;
    return weights.map((w) => {
        seen += w;
        const upTo = sum ? Math.round((cents * seen) / sum) : 0;
        const part = upTo - given;
        given = upTo;
        return part;
    });
};

// POST /orders/:id/split  { mode: equal, parts } | { mode: items, checks } | { mode: none }
export const splitOrder = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    const { mode, parts } = req.body;
    const { order, checks } = await runPosTx(async (tx) => {
        const order = await lockDineIn(tx, cashier.branchId, req.params.id);
        const items = await loadItems(tx, order.id);
        assertNothingUnsent(items);
        const paid = await paidCents(tx, order.id);
        const balance = toCents(order.totalAmount) - paid;
        if (balance <= 0) throw new ConflictError("Nothing is left to pay", { reason: "ALREADY_PAID" });
        // ما دُفع يبقى، ويُعاد تقسيم الباقي
        await dropUnpaidChecks(tx, order.id);
        const kept = await loadChecks(tx, order.id);

        let split: { cents: number; items: { orderItemId: string; quantity: number }[] | null }[] = [];
        if (mode === "equal") {
            if (balance < parts) throw new BadRequest("The bill is too small for this number of checks");
            split = shareOut(balance, Array(parts).fill(1)).map((cents) => ({ cents, items: null }));
        } else if (mode === "items") {
            const byItems = kept.filter((c) => c.items !== null).reduce((t, c) => t + toCents(c.amount), 0);
            if (byItems !== paid) {
                throw new ConflictError("Part of the bill was paid by amount, not by items. Split the rest equally", { reason: "ALREADY_PAID", paidAmount: fromCents(paid) });
            }
            const done = paidQuantities(kept);
            const left = new Map(items.map((i) => [i.id, i.quantity - (done.get(i.id) ?? 0)]));
            const asked = new Map<string, number>();
            const lists = (req.body.checks as { items: { orderItemId: string; quantity: number }[] }[]).map((c) => {
                const mine = new Map<string, number>();
                for (const i of c.items) {
                    if (!left.has(i.orderItemId)) throw badItem(i.orderItemId);
                    mine.set(i.orderItemId, (mine.get(i.orderItemId) ?? 0) + i.quantity);
                    asked.set(i.orderItemId, (asked.get(i.orderItemId) ?? 0) + i.quantity);
                }
                return [...mine].map(([orderItemId, quantity]) => ({ orderItemId, quantity }));
            });
            const wrong = [...left].filter(([id, n]) => (asked.get(id) ?? 0) !== n)
                .map(([orderItemId, expected]) => ({ orderItemId, expected, got: asked.get(orderItemId) ?? 0 }));
            if (wrong.length) throw unprocessable("Every item must be on a check exactly once", "SPLIT_QUANTITY_MISMATCH", { items: wrong });
            const price = new Map(items.map((i) => [i.id, i.quantity ? toCents(i.totalPrice) / i.quantity : 0]));
            const cents = shareOut(balance, lists.map((l) => l.reduce((t, i) => t + price.get(i.orderItemId)! * i.quantity, 0)));
            split = lists.map((l, i) => ({ cents: cents[i], items: l }));
        }
        const first = Math.max(0, ...kept.map((c) => c.number)) + 1;
        if (split.length) {
            await tx.insert(orderChecks).values(split.map((s, i) => ({
                id: uuidv4(), orderId: order.id, number: first + i, amount: fromCents(s.cents), items: s.items,
                // جزء مجاني بالكامل لا يحتاج دفع
                paidAt: s.cents === 0 ? new Date() : null,
            })));
        }
        await logOrderEvent(tx, order.id, "split", cashier.id, { mode, checks: split.length });
        return { order, checks: await loadChecks(tx, order.id) };
    });
    notifyDineIn(order);
    return SuccessResponse(res, { message: mode === "none" ? "Split removed" : "Bill split", data: { id: order.id, checks: checks.map(presentCheck) } });
};

// POST /orders/:id/payments  { checkId?, payments }
export const payOrder = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    const key = readIdempotencyKey(req, cashier);
    const payments = parsePayments(req.body.payments);
    const checkId: string | null = req.body.checkId || null;
    const { id: orderId } = await findBranchOrder(cashier.branchId, req.params.id);
    // المفتاح داخل الـ hash، فكل صفوف الطلب الواحد تُعرف به
    const hash = hashRequest({ key, orderId, checkId, payments });

    const answer = async (status: number) => {
        const order = await findBranchOrder(cashier.branchId, orderId);
        const data = await view(req, order);
        const rows = await db.select({ change: orderPayments.changeAmount }).from(orderPayments)
            .where(and(eq(orderPayments.orderId, orderId), eq(orderPayments.requestHash, hash)));
        const check = data.dineIn?.checks.find((c) => c.id === checkId);
        const done = order.posStatus === "completed";
        return SuccessResponse(res, {
            message: status === 201 ? "Payment saved" : "Payment already saved",
            data: {
                id: order.id, status: orderStatus(order), paymentStatus: orderPaymentStatus(order), totalAmount: data.totalAmount,
                paidAmount: data.paidAmount, balance: data.balance, change: fromCents(rows.reduce((t, r) => t + toCents(r.change), 0)),
                tableFreed: done, checks: data.dineIn?.checks ?? [],
                printJobs: [
                    ...(check ? [await buildBillJob(db, order, data, check)] : []),
                    ...(done && !check ? await buildOrderJobs(db, order, data, ["receipt"]) : []),
                ],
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
        const locked = await lockPosOrder(tx, cashier.branchId, orderId);
        if (await isRepeated(tx)) return null;
        if (locked.orderType === "dine_in" && ["completed", "refunded"].includes(locked.posStatus!)) {
            throw new ConflictError("This order is already paid", { reason: "ALREADY_PAID" });
        }
        const order = await lockDineIn(tx, cashier.branchId, orderId);
        assertNothingUnsent(await loadItems(tx, order.id));

        const total = toCents(order.totalAmount), before = await paidCents(tx, order.id), balance = total - before;
        const checks = await loadChecks(tx, order.id), check = checks.find((c) => c.id === checkId);
        if (checkId && !check) throw new NotFound("Check not found. The bill changed, split it again");
        if (check?.paidAt) throw new ConflictError("This check is already paid", { reason: "ALREADY_PAID" });
        const due = check ? toCents(check.amount) : balance;
        const paying = payments.reduce((t, p) => t + p.cents, 0);
        const info = { totalAmount: order.totalAmount, balance: fromCents(balance), due: fromCents(due) };
        if (paying > due) throw unprocessable("The payments are more than what is left. Send extra cash as tendered", "PAYMENT_EXCEEDS_BALANCE", info);
        if (check ? paying < due : !paying && due > 0) throw unprocessable(`${fromCents(due - paying)} is still to be paid`, "PAYMENT_REQUIRED", info);
        const unpaid = checks.filter((c) => !c.paidAt);
        if (!check && unpaid.length && paying < due) {
            throw unprocessable("The bill is split. Choose the check, or pay everything", "CHECK_REQUIRED", { ...info, checks: unpaid.map(presentCheck) });
        }

        await savePayments(tx, { session, orderId: order.id, cashierManId: cashier.id, payments, checkId, key, hash });
        if (check) await tx.update(orderChecks).set({ paidAt: new Date() }).where(and(eq(orderChecks.id, check.id), isNull(orderChecks.paidAt)));
        if (paying === balance) return completeDineIn(tx, order);
        await updatePosOrder(tx, order.id, { posPaymentStatus: "partial" });
        return { ...order, posPaymentStatus: "partial" as const };
    }).catch((err: any) => {
        const cause = err?.cause ?? err;
        throw cause?.code === "ER_DUP_ENTRY" && /order_payments_key/.test(cause.sqlMessage ?? "") ? keyConflict() : err;
    });
    if (saved) notifyDineIn(saved);
    return answer(saved ? 201 : 200);
};
