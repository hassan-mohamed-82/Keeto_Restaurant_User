import { createHash } from "crypto";
import { Request } from "express";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "../models/connection";
import {
    branches, captainOrders, cashierFinancialAccounts, cashiers, deliveryMen, discounts, FinancialAccounts, food, halls, groupModules, hallTables, orderChecks,
    orderItems, orderPayments, orderRefunds, orders, posOrderDetails, posSessions, printers, restaurants, users, type CheckItem, type PosSession,
} from "../models/schema";
import { BadRequest, ConflictError, NotFound } from "../Errors";
import type { CashierMan } from "../middlewares/cashierAuth";
import { lockAccounts, postLedgerEntry, type DbTx } from "./financialLedger.helper";
import { getLocalizedName, type Language } from "./localization.helper";
import { fromCents, toCents, toPositiveCents } from "./money.helper";
import { priceToCents } from "./posCatalog.helper";
import { posDetailsJoin, posOrderColumns, type OrderRow } from "./posOrderDetails.helper";
import { unprocessable, type CartLineInput, type PricedLine } from "./posPricing.helper";
import { notifyPosBranch } from "../services/socket/socketService";
import { SOCKET_EVENTS } from "../services/socket/socketEvents";
import type { CheckoutPayment } from "../validation/pos/carts";

type Db = DbTx | typeof db;
export type { OrderRow };

export const parseJson = <T>(value: unknown, fallback: T): T => {
    if (typeof value !== "string") return (value as T) ?? fallback;
    try {
        return JSON.parse(value) ?? fallback;
    } catch {
        return fallback;
    }
};

// ─── Request ─────────────────────────────────────────────────────────────

/** Scoped to the cashier, so two people can't collide on a key. */
export const readIdempotencyKey = (req: Request, cashier: CashierMan) => {
    const key = req.get("Idempotency-Key")?.trim();
    if (!key || key.length > 50) {
        throw new BadRequest("Header Idempotency-Key is required (a new UUID, at most 50 characters)", { reason: "IDEMPOTENCY_KEY_REQUIRED" });
    }
    return `pos:${cashier.id}:${key}`;
};

export const hashRequest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const keyConflict = () =>
    new ConflictError("This Idempotency-Key was used for a different request", { reason: "IDEMPOTENCY_CONFLICT" });

export const requireOpenSession = async (cashier: CashierMan) => {
    const rows = await db.select({ id: posSessions.id }).from(posSessions)
        .where(and(eq(posSessions.cashierManId, cashier.id), eq(posSessions.status, "open")));
    if (!rows.length) throw new ConflictError("Open a session first", { reason: "SESSION_NOT_OPEN" });
    return rows.map((r) => r.id);
};

/** The drawer that takes the money: X-Session-Id, or the only open session. */
export const pickSession = async (req: Request, cashier: CashierMan) => {
    const open = await requireOpenSession(cashier);
    const asked = req.get("X-Session-Id")?.trim();
    if (asked) {
        if (!open.includes(asked)) throw new ConflictError("This session is not open", { reason: "SESSION_NOT_OPEN" });
        return asked;
    }
    if (open.length > 1) throw unprocessable("Choose the drawer: send X-Session-Id", "SESSION_REQUIRED", { sessionIds: open });
    return open[0];
};

/** Locked first in every money transaction, so the session can't close halfway. */
export const lockSession = async (tx: DbTx, id: string, branchId: string): Promise<PosSession> => {
    const [session] = await tx.select().from(posSessions).where(eq(posSessions.id, id)).limit(1).for("update");
    if (!session || session.status !== "open") throw new ConflictError("This session is closed", { reason: "SESSION_NOT_OPEN" });
    if (session.branchId !== branchId) throw new ConflictError("This session belongs to another branch", { reason: "SESSION_NOT_OPEN" });
    return session;
};

/** Locks the accounts and checks that this POS may use them. */
export const lockPosAccounts = async (tx: DbTx, session: PosSession, ids: string[]) => {
    const refuse = (accountId: string) =>
        unprocessable("This account is off or not linked to this POS", "ACCOUNT_NOT_IN_POS", { financialAccountId: accountId });
    const [pos] = await tx.select({ cash: cashiers.financialAccountId }).from(cashiers).where(eq(cashiers.id, session.cashierId)).limit(1);
    const links = await tx.select({ id: cashierFinancialAccounts.financialAccountId }).from(cashierFinancialAccounts)
        .where(eq(cashierFinancialAccounts.cashierId, session.cashierId));
    const allowed = new Set([pos?.cash, ...links.map((l) => l.id)]);
    for (const id of ids) if (!allowed.has(id)) throw refuse(id);

    const accounts = await lockAccounts(tx, session.restaurantId, ids);
    for (const a of accounts.values()) if (!a.isActive || !a.type || a.branchId !== session.branchId) throw refuse(a.id);
    return accounts;
};

// ─── Payments ────────────────────────────────────────────────────────────

export type PaymentInput = { accountId: string; cents: number; tendered: number | null; reference: string | null };

export const parsePayments = (payments: CheckoutPayment[]): PaymentInput[] => payments.map((p) => ({
    accountId: p.financialAccountId, cents: toPositiveCents(p.amount),
    tendered: p.tendered === undefined || p.tendered === null || p.tendered === "" ? null : toPositiveCents(p.tendered, "tendered"),
    reference: p.reference || null,
}));

/** Checks the accounts, saves one row per payment and adds each to its account. */
export const savePayments = async (tx: DbTx, params: {
    session: PosSession; orderId: string; cashierManId: string; payments: PaymentInput[]; checkId?: string | null; key?: string; hash?: string;
}) => {
    const { session, orderId, payments } = params;
    const accounts = await lockPosAccounts(tx, session, payments.map((p) => p.accountId));
    for (const p of payments) {
        const account = accounts.get(p.accountId)!;
        if (account.type !== "cash" && p.tendered !== null && p.tendered !== p.cents) {
            throw unprocessable("Only cash can be more than the amount", "PAYMENT_EXCEEDS_BALANCE");
        }
        if (account.type !== "cash" && !p.reference) {
            throw unprocessable(`"${account.name}" needs the transaction number`, "REFERENCE_REQUIRED", { financialAccountId: account.id });
        }
        if (p.tendered !== null && p.tendered < p.cents) throw new BadRequest("tendered can't be less than amount");
    }
    for (const [i, p] of payments.entries()) {
        await tx.insert(orderPayments).values({
            id: uuidv4(), orderId, financialAccountId: p.accountId, sessionId: session.id, amount: fromCents(p.cents),
            tendered: p.tendered === null ? null : fromCents(p.tendered),
            changeAmount: fromCents(p.tendered === null ? 0 : p.tendered - p.cents), reference: p.reference, createdBy: params.cashierManId,
            createdAt: new Date(), checkId: params.checkId ?? null, idempotencyKey: i === 0 ? params.key ?? null : null, requestHash: params.hash ?? null,
        });
        await postLedgerEntry(tx, {
            restaurantId: session.restaurantId, accountId: p.accountId, cashierId: session.cashierId, sessionId: session.id,
            cents: p.cents, type: "sale", referenceType: "order", referenceId: orderId, note: p.reference, createdBy: params.cashierManId,
        });
    }
};

// ─── Lines ───────────────────────────────────────────────────────────────

export const newLineInput = (item: any): CartLineInput => ({
    id: uuidv4(), foodId: item.foodId, quantity: item.quantity ?? 1,
    weight: item.weight === undefined || item.weight === null ? null : String(item.weight),
    variations: item.variations ?? [], addons: item.addons ?? [], noteItemIds: item.noteItemIds ?? [], note: item.note || null,
});

/** The choices of a line in one fixed form, to see if they changed. */
export const choicesOf = (l: CartLineInput) => JSON.stringify([
    l.weight === null ? null : Number(l.weight), l.variations.flatMap((v) => v.optionIds.map((o) => `${v.variationId}:${o}`)).sort(),
    l.addons.map((a) => `${a.addonId}:${a.quantity}`).sort(), [...l.noteItemIds].sort(), l.note || null,
]);

const MAX_QUANTITY = 999;
/**
 * The same product with the same choices, add-ons, weight and note is one line with a bigger quantity.
 * Only new lines join another one. A line in the kitchen never grows: the new quantity must be sent too.
 */
export const joinSameLines = (lines: CartLineInput[], isNew: (l: CartLineInput) => boolean = () => true) => {
    const keyOf = (l: CartLineInput) => `${l.foodId}|${choicesOf(l)}`;
    const targets = new Map<string, CartLineInput>();
    for (const l of lines) if (!isNew(l) && !l.sent && !targets.has(keyOf(l))) targets.set(keyOf(l), l);
    return lines.filter((l) => {
        if (!isNew(l)) return true;
        const same = targets.get(keyOf(l));
        if (same && same.quantity + l.quantity <= MAX_QUANTITY) {
            same.quantity += l.quantity;
            return false;
        }
        targets.set(keyOf(l), l);
        return true;
    });
};

export const lineNote = (line: PricedLine, lang: Language) =>
    [...line.noteItems.map((n) => getLocalizedName(n, lang)), line.input.note].filter(Boolean).join(", ") || null;

/** Saves the priced lines with their names and prices as they are now. Returns the new ids. */
export const insertOrderItems = async (
    tx: DbTx, orderId: string, lines: PricedLine[], kitchenOf?: (lineId: string) => { round: number; sentAt: Date; voidedQuantity: number },
) => {
    // ids مرتبة، فتظهر الأصناف في الطلب والتذكرة بنفس ترتيب السلة
    const ids = lines.map(() => uuidv4()).sort();
    if (!lines.length) return ids;
    await tx.insert(orderItems).values(lines.map((l, i) => ({
        id: ids[i], orderId, foodId: l.food.id, quantity: l.input.quantity,
        basePrice: fromCents(l.baseCents), variationsPrice: fromCents(l.optionsCents), addonsPrice: fromCents(l.addonsCents),
        totalPrice: fromCents(l.lineCents), note: lineNote(l, "en"),
        variations: l.options.map((o) => ({
            variationId: o.variationId, variationName: o.variation.name, variationNameAr: o.variation.nameAr, variationNameFr: o.variation.nameFr,
            optionId: o.optionId, optionName: o.name, optionNameAr: o.nameAr, optionNameFr: o.nameFr,
            additionalPrice: fromCents(o.cents), price: fromCents(o.cents), priceMode: o.priceMode,
        })),
        addons: l.addons.map((a) => ({
            addonId: a.addonId, id: a.addonId, name: a.name, nameAr: a.nameAr, nameFr: a.nameFr, price: fromCents(a.cents), quantity: a.quantity,
        })),
        ...kitchenOf?.(l.input.id),
        orderedWeight: l.weight, finalWeight: l.weight, weightUnit: l.weight === null ? null : l.food.row.weight_unit ?? "kg" as const,
    })));
    return ids;
};

/** The dine-in version of joinSameLines: adds to items that wait to be sent, at the same price. Returns the id of each line. */
export const addOrderItems = async (tx: DbTx, orderId: string, lines: PricedLine[]) => {
    const waiting = await tx.select().from(orderItems).where(and(eq(orderItems.orderId, orderId), isNull(orderItems.sentAt))).for("update");
    const keyOf = (weight: string | null, options: any[], addons: any[], prices: (string | null)[], note: string | null) => JSON.stringify([
        weight === null ? null : Number(weight), options.map((o) => `${o.variationId}:${o.optionId}`).sort(),
        addons.map((a) => `${a.addonId}:${a.quantity}`).sort(), prices.map((p) => priceToCents(p)), note || null,
    ]);
    const found = lines.map((l) => {
        const key = keyOf(l.weight, l.options, l.addons, [l.baseCents, l.optionsCents, l.addonsCents].map(fromCents), lineNote(l, "en"));
        return waiting.find((i) => i.foodId === l.food.id && i.quantity + l.input.quantity <= MAX_QUANTITY && key === keyOf(
            i.orderedWeight, parseJson<any[]>(i.variations, []), parseJson<any[]>(i.addons, []), [i.basePrice, i.variationsPrice, i.addonsPrice], i.note,
        ));
    });
    for (const [n, item] of found.entries()) {
        if (!item) continue;
        const line = lines[n], quantity = item.quantity + line.input.quantity;
        const [{ max }] = await tx.select({ max: food.Maximum_Purchase }).from(food).where(eq(food.id, item.foodId));
        if (max && quantity > max) throw unprocessable(`The maximum quantity of "${line.food.name}" is ${max}`, "FOOD_UNAVAILABLE", { itemId: item.id });
        await tx.update(orderItems).set({ quantity, totalPrice: fromCents(priceToCents(item.totalPrice) + line.lineCents) }).where(eq(orderItems.id, item.id));
    }
    const added = await insertOrderItems(tx, orderId, lines.filter((_, n) => !found[n]));
    return found.map((item) => item?.id ?? added.shift()!);
};

export const countDiscountUse = async (tx: DbTx, ids: string[]) => {
    for (const id of ids) {
        await tx.update(discounts).set({ usedCount: sql`COALESCE(${discounts.usedCount}, 0) + 1` }).where(eq(discounts.id, id));
    }
};

export const branchSnapshotOf = (branch: typeof branches.$inferSelect | undefined) => (branch ? {
    id: branch.id, name: branch.name, nameAr: branch.nameAr, nameFr: branch.nameFr, address: branch.address,
    addressAr: branch.addressAr, addressFr: branch.addressFr, phone: branch.phoneNumber, zoneId: branch.zoneId,
} : null);

// ─── Order object ────────────────────────────────────────────────────────

const lineName = (item: { name: string; nameAr: string; nameFr: string }, lang: Language) => getLocalizedName(item, lang);

export const loadOrderParts = async (conn: Db, orderIds: string[]) => {
    const [items, payments, refunds] = await Promise.all([
        conn.select({ item: orderItems, name: food.name, nameAr: food.nameAr, nameFr: food.nameFr, image: food.image }).from(orderItems)
            .innerJoin(food, eq(food.id, orderItems.foodId)).where(inArray(orderItems.orderId, orderIds))
            // جولات المطبخ بالترتيب، وما لم يُرسل بعد في الآخر
            .orderBy(sql`${orderItems.round} IS NULL`, asc(orderItems.round), asc(orderItems.id)),
        conn.select({ payment: orderPayments, accountName: FinancialAccounts.name, type: FinancialAccounts.type }).from(orderPayments)
            .innerJoin(FinancialAccounts, eq(FinancialAccounts.id, orderPayments.financialAccountId))
            .where(inArray(orderPayments.orderId, orderIds)).orderBy(asc(orderPayments.createdAt), asc(orderPayments.id)),
        conn.select().from(orderRefunds).where(inArray(orderRefunds.orderId, orderIds)).orderBy(asc(orderRefunds.createdAt)),
    ]);
    return { items, payments, refunds };
};
export type OrderParts = Awaited<ReturnType<typeof loadOrderParts>>;

export const findBranchOrder = async (branchId: string, id: string): Promise<OrderRow> => {
    const [order] = await db.select(posOrderColumns).from(orders).leftJoin(posOrderDetails, posDetailsJoin)
        .where(and(eq(orders.id, id), eq(orders.branchId, branchId))).limit(1);
    if (!order) throw new NotFound("Order not found");
    return order;
};

/** POS actions never touch an online order: it has its own payment, wallet and points rules. */
export const lockPosOrder = async (tx: DbTx, branchId: string, id: string) => {
    const [order] = await tx.select(posOrderColumns).from(orders).leftJoin(posOrderDetails, posDetailsJoin)
        .where(and(eq(orders.id, id), eq(orders.branchId, branchId))).limit(1).for("update");
    if (!order) throw new NotFound("Order not found");
    if (!order.posStatus) throw new ConflictError("This is an online order. Change it from the admin panel", { reason: "ONLINE_ORDER" });
    return order;
};

export const orderStatus = (o: OrderRow) => o.posStatus ?? o.status;
export const orderPaymentStatus = (o: OrderRow) =>
    o.posPaymentStatus ?? (o.paymentStatus === "paid" ? "paid" : "unpaid");

export const notifyPosOrder = (order: OrderRow) => notifyPosBranch(order.branchId!, SOCKET_EVENTS.POS_ORDER_UPDATED, {
    id: order.id, status: orderStatus(order), paymentStatus: orderPaymentStatus(order),
});

/** Choices of one line as text, for the screen and the ticket. */
export const describeLine = (item: typeof orderItems.$inferSelect, lang: Language) => {
    const pick = (o: any, key: string) => getLocalizedName({ name: o[key] ?? "", nameAr: o[`${key}Ar`], nameFr: o[`${key}Fr`] }, lang);
    const variations = parseJson<any[]>(item.variations, []);
    const addons = parseJson<any[]>(item.addons, []);
    return {
        variations: (Array.isArray(variations) ? variations : []).map((v) => ({
            variationId: v.variationId, name: pick(v, "variationName"), optionId: v.optionId, option: pick(v, "optionName"),
        })),
        addons: (Array.isArray(addons) ? addons : []).map((a) => ({
            addonId: a.addonId ?? a.id, name: pick(a, "name"), quantity: a.quantity ?? 1,
        })),
    };
};

export const presentCheck = (c: typeof orderChecks.$inferSelect) => ({
    id: c.id, number: c.number, label: `Check ${c.number}`, total: c.amount, balance: c.paidAt ? "0.00" : c.amount,
    status: c.paidAt ? "paid" as const : "unpaid" as const, paidAt: c.paidAt, items: parseJson<CheckItem[] | null>(c.items, null),
});

/**
 * Tables whose order was merged into one of these orders. The guests still sit there, so a table stays
 * with that order until it is closed. A table that was given back has no table_id on its merged order.
 */
export const loadMergedTables = async (conn: Db, orderIds: string[]) => {
    if (!orderIds.length) return [];
    const rows = await conn.select({
        orderId: posOrderDetails.mergedIntoId, sourceOrderId: posOrderDetails.orderId,
        id: hallTables.id, number: hallTables.tblNumber, hallId: hallTables.hallId, capacity: hallTables.capacity,
    }).from(posOrderDetails).innerJoin(hallTables, eq(hallTables.id, posOrderDetails.tableId))
        .where(and(inArray(posOrderDetails.mergedIntoId, orderIds), eq(posOrderDetails.posStatus, "merged")));
    return rows.sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }));
};

/** "T5 + T6" on every paper of merged tables. */
export const tableLabel = (dineIn: { table: { number: string } | null; mergedTables: { number: string }[] } | null) =>
    [dineIn?.table, ...(dineIn?.mergedTables ?? [])].flatMap((t) => (t ? [t.number] : [])).join(" + ");

/** Talabat and the like. null = the restaurant's own order. */
const platformName = async (conn: Db, groupModuleId: string | null) => {
    if (!groupModuleId) return null;
    const [row] = await conn.select({ name: groupModules.groupName }).from(groupModules).where(eq(groupModules.id, groupModuleId)).limit(1);
    return row?.name ?? null;
};

export const presentOrder = async (conn: Db, order: OrderRow, lang: Language) => {
    const [parts, [customer], [driver], [table], [captain], checks, merged, groupModuleName] = await Promise.all([
        loadOrderParts(conn, [order.id]),
        order.userId
            ? conn.select({ id: users.id, name: users.name, phone: users.phone }).from(users).where(eq(users.id, order.userId)).limit(1)
            : Promise.resolve([]),
        order.deliveryManId
            ? conn.select({ id: deliveryMen.id, name: deliveryMen.name, phone: deliveryMen.phone }).from(deliveryMen)
                .where(eq(deliveryMen.id, order.deliveryManId)).limit(1)
            : Promise.resolve([]),
        order.tableId
            ? conn.select({ id: hallTables.id, number: hallTables.tblNumber, hallId: halls.id, hallName: halls.name }).from(hallTables)
                .innerJoin(halls, eq(halls.id, hallTables.hallId)).where(eq(hallTables.id, order.tableId)).limit(1)
            : Promise.resolve([]),
        order.captainId
            ? conn.select({ id: captainOrders.id, name: captainOrders.name }).from(captainOrders).where(eq(captainOrders.id, order.captainId)).limit(1)
            : Promise.resolve([]),
        order.posStatus && order.orderType === "dine_in"
            ? conn.select().from(orderChecks).where(eq(orderChecks.orderId, order.id)).orderBy(asc(orderChecks.number))
            : Promise.resolve([]),
        order.posStatus && order.orderType === "dine_in" ? loadMergedTables(conn, [order.id]) : Promise.resolve([]),
        platformName(conn, order.groupModuleId),
    ]);
    const total = priceToCents(order.totalAmount);
    const paid = order.posStatus
        ? parts.payments.reduce((t, p) => t + toCents(p.payment.amount), 0)
        : orderPaymentStatus(order) === "paid" ? total : 0;
    const refunded = parts.refunds.reduce((t, r) => t + toCents(r.amount), 0);
    return {
        id: order.id,
        orderNumber: order.orderNumber,
        dailyOrderNumber: order.dailyOrderNumber,
        orderType: order.orderType,
        orderSource: order.orderSource,
        status: orderStatus(order),
        paymentStatus: orderPaymentStatus(order),
        sessionId: order.posSessionId,
        cashierManId: order.cashierManId,
        groupModuleId: order.groupModuleId,
        groupModuleName,
        customer: customer ?? null,
        delivery: order.orderType === "delivery" ? {
            addressId: order.addressId,
            address: parseJson<Record<string, any> | null>(order.shippingAddress, null),
            driver: driver ?? null,
            shippingStatus: order.shippingStatus,
            isCashCollected: !!order.isCashCollected,
            cashCollectedAt: order.cashCollectedAt,
        } : null,
        // للصالة فقط
        dineIn: order.posStatus && order.orderType === "dine_in" ? {
            table: table ?? null, guests: order.guests, captain: captain ?? null, mergedIntoId: order.mergedIntoId,
            mergedTables: merged.map(({ id, number, hallId }) => ({ id, number, hallId })),
            checks: checks.map(presentCheck),
        } : null,
        items: parts.items.map(({ item, ...n }) => ({
            id: item.id,
            foodId: item.foodId,
            name: lineName(n, lang), image: n.image || null,
            quantity: item.quantity,
            weight: item.orderedWeight,
            weightUnit: item.weightUnit,
            unitPrice: fromCents(item.quantity ? Math.round(priceToCents(item.totalPrice) / item.quantity) : 0),
            lineTotal: item.totalPrice,
            ...describeLine(item, lang),
            note: item.note,
            refundedQuantity: item.refundedQuantity,
            round: item.round,
            sentAt: item.sentAt,
            voidedQuantity: item.voidedQuantity,
        })),
        couponCode: order.couponCode,
        subtotal: order.subtotal,
        discountAmount: order.discountAmount ?? "0.00",
        serviceCharge: order.serviceCharge ?? "0.00",
        deliveryFee: order.deliveryFee ?? "0.00",
        taxAmount: order.taxAmount,
        includedTaxAmount: order.includedTaxAmount,
        totalAmount: order.totalAmount,
        paidAmount: fromCents(paid),
        refundedAmount: fromCents(refunded),
        // المنصة تدفع لاحقاً، والطلب الملغي لا يُطلب دفعه
        balance: fromCents(order.isPlatformDue || order.status === "cancelled" ? 0 : Math.max(0, total - paid)),
        payments: parts.payments.map(({ payment, accountName, type }) => ({
            id: payment.id, financialAccountId: payment.financialAccountId, accountName, type, amount: payment.amount,
            tendered: payment.tendered, change: payment.changeAmount, reference: payment.reference, checkId: payment.checkId,
        })),
        note: order.note,
        cancelReason: order.cancelReason,
        createdAt: order.createdAt,
    };
};
export type PresentedOrder = Awaited<ReturnType<typeof presentOrder>>;

// ─── Printing ────────────────────────────────────────────────────────────

export type PrintLine = { text: string; bold?: boolean; size?: number };
export type PrintItem = {
    name: string; quantity: number; weight: string | null; weightUnit: string | null; lineTotal: string; note: string | null;
    variations: { name: string; option: string }[]; addons: { name: string; quantity: number }[];
};

const itemLines = (item: PrintItem, withPrice: boolean): PrintLine[] => [
    {
        text: `${item.quantity} x ${item.name}${item.weight ? ` (${Number(item.weight)} ${item.weightUnit ?? "kg"})` : ""}`
            + (withPrice ? `  ${item.lineTotal}` : ""),
        bold: !withPrice,
    },
    ...item.variations.map((v) => ({ text: `  ${v.name}: ${v.option}` })),
    ...item.addons.map((a) => ({ text: `  + ${a.quantity > 1 ? `${a.quantity} x ` : ""}${a.name}` })),
    ...(item.note ? [{ text: `  - ${item.note}` }] : []),
];

type Totals = { subtotal: string; discountAmount: string; serviceCharge: string; taxAmount: string; deliveryFee: string; totalAmount: string };
const totalLines = (t: Totals): PrintLine[] => [
    { text: `Subtotal  ${t.subtotal}` },
    ...(priceToCents(t.discountAmount) ? [{ text: `Discount  -${t.discountAmount}` }] : []),
    ...(priceToCents(t.serviceCharge) ? [{ text: `Service  ${t.serviceCharge}` }] : []),
    ...(priceToCents(t.taxAmount) ? [{ text: `Tax  ${t.taxAmount}` }] : []),
    ...(priceToCents(t.deliveryFee) ? [{ text: `Delivery  ${t.deliveryFee}` }] : []),
    { text: `Total  ${t.totalAmount}`, bold: true, size: 2 },
];

/** Who and where, for the driver's receipt. */
const deliveryLines = (view: PresentedOrder): PrintLine[] => {
    const a = view.delivery?.address;
    if (!a) return [];
    return [
        { text: `${view.customer?.name ?? ""}  ${a.phone ?? view.customer?.phone ?? ""}`.trim(), bold: true },
        { text: [a.addressZoneName, a.street, a.building].filter(Boolean).join(", ") },
        ...(a.floor || a.apartment ? [{ text: [a.floor && `Floor ${a.floor}`, a.apartment && `Apt ${a.apartment}`].filter(Boolean).join(", ") }] : []),
        ...(a.landmark ? [{ text: String(a.landmark) }] : []),
    ];
};

type PrinterRole = "receipt" | "kitchen";
/** The branch's printer for this paper: one with exactly this role, else one that prints all. null = none or several, so the app chooses. */
const pickPrinter = (list: { id: string; role: string }[], role: PrinterRole) => {
    const own = list.filter((p) => p.role === role);
    const fit = own.length ? own : list.filter((p) => p.role === "all");
    return fit.length === 1 ? fit[0].id : null;
};

export const printHeader = async (conn: Db, restaurantId: string, branchId: string) => {
    const [[r], [b], list] = await Promise.all([
        conn.select({ name: restaurants.name }).from(restaurants).where(eq(restaurants.id, restaurantId)).limit(1),
        conn.select({ name: branches.name }).from(branches).where(eq(branches.id, branchId)).limit(1),
        conn.select({ id: printers.id, role: printers.role }).from(printers).where(and(eq(printers.restaurantId, restaurantId), eq(printers.branchId, branchId))),
    ]);
    return {
        title: [{ text: r?.name ?? "", bold: true, size: 2 }, { text: b?.name ?? "" }] as PrintLine[],
        printerFor: (role: PrinterRole) => pickPrinter(list, role),
    };
};

type KitchenPaper = { round: number } | { reason: string; voids: { id: string; quantity: number }[] };
/** The kitchen paper as a PDF, in the design of the receipt but without prices. */
const kitchenPdf = (path: string, what: KitchenPaper | { all: "kitchen" | "void" }) => {
    const query: Record<string, string> | null = "round" in what ? { round: String(what.round) }
        : "voids" in what ? { void: what.voids.map((v) => `${v.id}:${v.quantity}`).join(","), reason: what.reason }
        : what.all === "void" ? { void: "all" } : null;
    return `/api/pos/${path}/kitchen-receipt${query ? `?${new URLSearchParams(query)}` : ""}`;
};

/** The same paper as a PDF in the design of the admin receipt. */
const orderPdf = (orderId: string, checkId?: string) => `/api/pos/orders/${orderId}/receipt${checkId ? `?checkId=${checkId}` : ""}`;

/** "TAKEAWAY", or "TAKEAWAY - Talabat" when a platform sent the order. */
const typeText = (orderType: string | null, platform: string | null) =>
    [String(orderType).toUpperCase().replace("_", " "), platform].filter(Boolean).join(" - ");

type PrintedCart = { id: string; restaurantId: string; branchId: string; orderType: string; groupModuleId: string | null; label: string | null };

export const buildCheckJob = async (conn: Db, cart: PrintedCart, items: PrintItem[], totals: Totals) => {
    const { title, printerFor } = await printHeader(conn, cart.restaurantId, cart.branchId);
    return {
        printerId: printerFor("receipt"), type: "check" as const, copies: 1, pdfUrl: `/api/pos/carts/${cart.id}/receipt`,
        lines: [
            ...title, { text: typeText(cart.orderType, await platformName(conn, cart.groupModuleId)), bold: true },
            { text: `CHECK${cart.label ? ` ${cart.label}` : ""} - NOT PAID`, bold: true },
            ...items.flatMap((i) => itemLines(i, true)), ...totalLines(totals),
        ],
    };
};

/** The kitchen paper of a cart that is not paid yet. The order will have the same number. */
export const buildCartKitchenJob = async (
    conn: Db, cart: PrintedCart & { dailyOrderNumber: number | null; holdLabel: string | null },
    items: PrintItem[], what: KitchenPaper,
) => {
    const { printerFor } = await printHeader(conn, cart.restaurantId, cart.branchId);
    const isVoid = "reason" in what;
    const name = [cart.label, cart.holdLabel].filter(Boolean).join("  ");
    return {
        printerId: printerFor("kitchen"), type: isVoid ? "void" as const : "kitchen" as const, copies: 1, round: isVoid ? undefined : what.round,
        pdfUrl: kitchenPdf(`carts/${cart.id}`, what),
        lines: [
            ...(isVoid ? [{ text: "VOID", bold: true, size: 2 }] : []),
            { text: `#${cart.dailyOrderNumber}  ${typeText(cart.orderType, await platformName(conn, cart.groupModuleId))}`, bold: true, size: 2 },
            ...(name ? [{ text: name, bold: true }] : []),
            { text: isVoid ? what.reason : `Round ${what.round}` }, ...items.flatMap((i) => itemLines(i, false)),
        ] as PrintLine[],
    };
};

const orderHead = (order: OrderRow, view: PresentedOrder): PrintLine[] => [
    { text: `#${order.dailyOrderNumber ?? order.orderNumber}  ${typeText(order.orderType, view.groupModuleName)}`, bold: true, size: 2 },
    ...(view.dineIn ? [{
        text: [tableLabel(view.dineIn) && `Table ${tableLabel(view.dineIn)}`, view.dineIn.guests && `Guests ${view.dineIn.guests}`, view.dineIn.captain?.name]
            .filter(Boolean).join("  "),
        bold: true, size: 2,
    }] : []),
];

/** The kitchen paper of one round, or of the items just voided. */
export const buildKitchenJob = async (
    conn: Db, order: OrderRow, view: PresentedOrder, items: PresentedOrder["items"], what: { round: number } | { reason: string }
) => {
    const { printerFor } = await printHeader(conn, order.restaurantId, order.branchId!);
    const isVoid = "reason" in what;
    return {
        printerId: printerFor("kitchen"), type: isVoid ? "void" as const : "kitchen" as const, copies: 1, round: isVoid ? undefined : what.round,
        pdfUrl: kitchenPdf(`orders/${order.id}`, isVoid ? { reason: what.reason, voids: items } : what),
        lines: [
            ...(isVoid ? [{ text: "VOID", bold: true, size: 2 }] : []), ...orderHead(order, view),
            { text: isVoid ? what.reason : `Round ${what.round}` }, ...items.flatMap((i) => itemLines(i, false)),
        ],
    };
};

/** The bill before payment, or one part of a split bill. A paid part prints as its receipt. */
export const buildBillJob = async (conn: Db, order: OrderRow, view: PresentedOrder, check?: ReturnType<typeof presentCheck>) => {
    const { title, printerFor } = await printHeader(conn, order.restaurantId, order.branchId!);
    const items = view.items.filter((i) => i.quantity > 0);
    const mine = check?.items?.flatMap((c) => {
        const item = items.find((i) => i.id === c.orderItemId);
        return item ? [{ ...item, quantity: c.quantity, lineTotal: fromCents(Math.round((priceToCents(item.lineTotal) * c.quantity) / item.quantity)) }] : [];
    });
    const paid = check?.status === "paid";
    return {
        printerId: printerFor("receipt"), type: paid ? "receipt" as const : "check" as const, copies: 1, pdfUrl: orderPdf(order.id, check?.id),
        lines: [
            ...title, ...orderHead(order, view), { text: `${check ? check.label.toUpperCase() : "CHECK"} - ${paid ? "PAID" : "NOT PAID"}`, bold: true },
            ...(mine ?? items).flatMap((i) => itemLines(i, true)),
            ...(mine ? [] : totalLines({ ...view })),
            ...(check
                ? [{ text: `This check  ${check.total}`, bold: true, size: 2 }]
                : priceToCents(view.paidAmount) ? [{ text: `Paid  ${view.paidAmount}` }, { text: `To pay  ${view.balance}`, bold: true, size: 2 }] : []),
        ] as PrintLine[],
    };
};

export const buildOrderJobs = async (conn: Db, order: OrderRow, view: PresentedOrder, types: ("kitchen" | "receipt" | "void")[]) => {
    const { title, printerFor } = await printHeader(conn, order.restaurantId, order.branchId!);
    const number = orderHead(order, view);
    const items = view.items.filter((i) => i.quantity > 0);
    // المطبخ لا يعرف شيئاً عما لم يُرسل
    const cooked = view.dineIn ? items.filter((i) => i.sentAt) : items;
    return types.map((type) => ({
        printerId: printerFor(type === "receipt" ? "receipt" : "kitchen"), type, copies: 1, round: type === "kitchen" ? 1 : undefined, 
        pdfUrl: type === "receipt" ? orderPdf(order.id) : kitchenPdf(`orders/${order.id}`, { all: type }),
        lines: (type === "receipt"
            ? [
                ...title, ...number, { text: order.orderNumber }, ...deliveryLines(view), ...items.flatMap((i) => itemLines(i, true)), ...totalLines({ ...view }),
                ...view.payments.flatMap((p) => [
                    { text: `${p.accountName}  ${p.tendered ?? p.amount}` },
                    ...(priceToCents(p.change) ? [{ text: `Change  ${p.change}` }] : []),
                ]),
                ...(view.delivery && priceToCents(view.balance) ? [{ text: `COLLECT CASH  ${view.balance}`, bold: true, size: 2 }] : []),
                ...(order.isPlatformDue ? [{ text: "Paid by the platform" }] : []),
            ]
            : [
                ...(type === "void" ? [{ text: "CANCELLED", bold: true, size: 2 }] : []),
                ...number, ...cooked.flatMap((i) => itemLines(i, false)),
            ]) as PrintLine[],
    }));
};
