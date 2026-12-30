import { Request, Response } from "express";
import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, like, or, sql } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "../../models/connection";
import {
    addresses, branches, cashierMen, coupons, couponUsages, food, orders, posOrderDetails, posCartItems, posCarts, restaurantSettings, users,
    type PosCart, type PosCartItem,
} from "../../models/schema";
import { AppError, BadRequest, ConflictError, NotFound } from "../../Errors";
import { SuccessResponse } from "../../utils/response";
import { assertCashierPermission, getCashier, type CashierMan } from "../../middlewares/cashierAuth";
import type { DbTx } from "../../helpers/financialLedger.helper";
import { getNextDailyOrderNumber } from "../../helpers/getNextDailyOrderNumber";
import { extractLang, getLocalizedName, type Language } from "../../helpers/localization.helper";
import { findCashPaymentMethodId } from "../../helpers/cashPaymentMethod.helper";
import { fromCents, toCents } from "../../helpers/money.helper";
import { loadPosModule } from "../../helpers/posCatalog.helper";
import { assertNotBlocked, findCustomer, presentAddress, resolveZone, visibleAddresses } from "../../helpers/posDelivery.helper";
import {
    branchSnapshotOf, buildCartKitchenJob, buildCheckJob, buildKitchenJob, buildOrderJobs, countDiscountUse, hashRequest, insertOrderItems, keyConflict, lineNote, lockSession,
    newLineInput, parseJson, parsePayments, pickSession, presentOrder, readIdempotencyKey, requireOpenSession, savePayments, type OrderRow, type PrintItem,
} from "../../helpers/posOrder.helper";
import {
    countCouponUses, couponUserLimit, pricePosCart, unprocessable, type CartLineInput, type PricedCart, type PricedLine, type SentLine,
} from "../../helpers/posPricing.helper";
import { cartKitchenReceipt, cartReceipt, sendReceipt, type KitchenQuery } from "../../helpers/posReceipt.helper";
import { runOpeningTx, runPosTx } from "../../helpers/posSession.helper";
import { notifyPosBranch } from "../../services/socket/socketService";
import { SOCKET_EVENTS } from "../../services/socket/socketEvents";
import { insertPosOrder, posDetailsJoin, posOrderColumns } from "../../helpers/posOrderDetails.helper";

const HOLD_HOURS = 12;

export const cartLabel = (n: number | null) => (n === null ? null : `H-${String(n).padStart(2, "0")}`);
/** A held cart that waited too long counts as expired, without a background job. */
const liveStatus = (c: PosCart) => (c.status === "held" && c.expiresAt && c.expiresAt <= new Date() ? "expired" : c.status);

export const loadLines = async (conn: DbTx | typeof db, cartId: string) => conn.select().from(posCartItems)
    .where(and(eq(posCartItems.cartId, cartId), isNull(posCartItems.removedAt)))
    .orderBy(asc(posCartItems.sort), asc(posCartItems.createdAt));

export const toInput = (r: PosCartItem): CartLineInput => ({
    id: r.id, foodId: r.foodId, quantity: r.quantity, weight: r.weight,
    variations: parseJson(r.variations, []), addons: parseJson(r.addons, []), noteItemIds: parseJson(r.noteItemIds, []), note: r.note,
    sent: r.sentAt ? parseJson<SentLine | null>(r.sentLine, null) : null,
});

export const findCart = async (cashier: CashierMan, id: string) => {
    const [cart] = await db.select().from(posCarts)
        .where(and(eq(posCarts.id, id), eq(posCarts.branchId, cashier.branchId))).limit(1);
    if (!cart) throw new NotFound("Cart not found");
    return cart;
};

export const lockCart = async (tx: DbTx, id: string) => {
    const [cart] = await tx.select().from(posCarts).where(eq(posCarts.id, id)).limit(1).for("update");
    return cart;
};

export const assertUsable = (cart: PosCart) => {
    const status = liveStatus(cart);
    if (status === "converted") {
        throw new ConflictError("This cart already became an order", { reason: "CART_CONVERTED", orderId: cart.orderId });
    }
    if (status !== "active" && status !== "held") {
        throw new ConflictError(`This cart is ${status}`, { reason: "CART_NOT_ACTIVE", status });
    }
};

export const notifyCart = (cart: Pick<PosCart, "id" | "branchId" | "status" | "version" | "holdNumber" | "orderStatus">) =>
    notifyPosBranch(cart.branchId, SOCKET_EVENTS.POS_CART_UPDATED, {
        id: cart.id, label: cartLabel(cart.holdNumber), status: cart.status, version: cart.version, orderStatus: cart.orderStatus,
    });

const loadParty = async (cart: Pick<PosCart, "userId" | "addressId">) => {
    const [[customer], [address]] = await Promise.all([
        cart.userId ? db.select({ id: users.id, name: users.name, phone: users.phone }).from(users).where(eq(users.id, cart.userId)) : [],
        cart.addressId ? db.select().from(addresses).where(eq(addresses.id, cart.addressId)) : [],
    ]);
    return { customer: customer ?? null, address: address ?? null };
};

const presentCart = async (cart: PosCart, rows: PosCartItem[], priced: PricedCart, lang: Language) => {
    const { customer, address } = await loadParty(cart);
    const byId = new Map(priced.lines.map((l) => [l.input.id, l]));
    // الصورة، واسم صنف وقف بيعه حتى يعرف الكاشير ما الذي يحذفه
    const foods = new Map((rows.length
        ? await db.select({ id: food.id, name: food.name, nameAr: food.nameAr, nameFr: food.nameFr, image: food.image }).from(food)
            .where(inArray(food.id, rows.map((r) => r.foodId)))
        : []).map((f) => [f.id, f]));
    return {
        id: cart.id,
        label: cartLabel(cart.holdNumber),
        holdLabel: cart.holdLabel,
        version: cart.version,
        status: liveStatus(cart),
        // null = لم يُرسل شيء للمطبخ بعد
        orderStatus: cart.orderStatus,
        dailyOrderNumber: cart.dailyOrderNumber,
        orderType: cart.orderType,
        groupModuleId: cart.groupModuleId,
        customer,
        addressId: cart.addressId,
        address: address && presentAddress(address),
        couponCode: cart.couponCode,
        orderId: cart.orderId,
        items: rows.map((r) => {
            const line = byId.get(r.id);
            const input = toInput(r);
            const known = line?.food ?? foods.get(r.foodId);
            return {
                id: r.id, foodId: r.foodId, name: known ? getLocalizedName(known, lang) : null,
                image: foods.get(r.foodId)?.image || null, quantity: r.quantity,
                weight: line ? line.weight : r.weight, unitPrice: line ? fromCents(line.unitCents) : r.unitPrice,
                lineTotal: line ? fromCents(line.lineCents) : "0.00", available: !!line,
                variations: input.variations.map((v) => {
                    const options = line?.options.filter((o) => o.variationId === v.variationId) ?? [];
                    return {
                        ...v, name: options[0] ? getLocalizedName(options[0].variation, lang) : null,
                        options: options.map((o) => ({ optionId: o.optionId, name: getLocalizedName(o, lang) })),
                    };
                }),
                addons: input.addons.map((a) => {
                    const addon = line?.addons.find((x) => x.addonId === a.addonId);
                    return { ...a, name: addon ? getLocalizedName(addon, lang) : null };
                }),
                noteItemIds: input.noteItemIds,
                noteItems: line?.noteItems.map((n) => ({ id: n.id, name: getLocalizedName(n, lang) })) ?? [],
                note: r.note,
                round: r.round,
                sentAt: r.sentAt,
                voidedQuantity: r.voidedQuantity,
            };
        }),
        subtotal: fromCents(priced.subtotal),
        discountAmount: fromCents(priced.discount),
        serviceCharge: "0.00",
        deliveryFee: fromCents(priced.deliveryFee),
        taxAmount: fromCents(priced.tax),
        includedTaxAmount: fromCents(priced.includedTax),
        totalAmount: fromCents(priced.total),
        expiresAt: cart.status === "held" ? cart.expiresAt : null,
        updatedAt: cart.updatedAt,
    };
};

type CartHead = Pick<PosCart, "restaurantId" | "branchId" | "orderType" | "groupModuleId" | "couponCode" | "userId" | "addressId">;

export const price = async (cart: CartHead, lines: CartLineInput[], lenient = false) => {
    const platform = await loadPosModule(cart.restaurantId, cart.branchId, cart.orderType, cart.groupModuleId);
    const { address } = await loadParty({ userId: null, addressId: cart.orderType === "delivery" ? cart.addressId : null });
    let deliveryError: string | null = null;
    const zone = address && await resolveZone(cart.restaurantId, cart.branchId, address).catch((err) => {
        // سلة محفوظة: المنطقة اتقفلت بعد الحفظ
        if (!lenient || !(err instanceof AppError)) throw err;
        deliveryError = err.message;
        return null;
    });
    const priced = await pricePosCart({
        restaurantId: cart.restaurantId, branchId: cart.branchId, orderType: cart.orderType, couponCode: cart.couponCode, lines, lenient,
        platform, customerId: cart.userId, deliveryCents: zone ? zone.cents : null,
    });
    return { ...priced, platform, address, zone, deliveryError: deliveryError as string | null };
};

/** The customer must be a customer of this restaurant, and the address one of theirs. */
const checkParty = async (cashier: CashierMan, head: Pick<CartHead, "orderType" | "userId" | "addressId">) => {
    if (head.userId) await assertNotBlocked(db, cashier.restaurantId, await findCustomer(db, cashier.restaurantId, head.userId));
    if (!head.addressId) return;
    if (head.orderType !== "delivery") throw new BadRequest("addressId is only for delivery");
    if (!head.userId) throw unprocessable("Choose the customer first", "CUSTOMER_REQUIRED");
    const list = await visibleAddresses(db, cashier.restaurantId, [head.userId]);
    if (!list.some((a) => a.id === head.addressId)) throw new NotFound("Address not found");
};

export const loadView = async (id: string, priced: PricedCart, lang: Language) => {
    const [[cart], rows] = await Promise.all([db.select().from(posCarts).where(eq(posCarts.id, id)), loadLines(db, id)]);
    return presentCart(cart, rows, priced, lang);
};

/** Prices now, and what changed since the cashier last saw the cart. */
const reviewCart = async (cart: PosCart, lang: Language) => {
    const rows = await loadLines(db, cart.id);
    const priced = await price(cart, rows.map(toInput), true);
    const byId = new Map(priced.lines.map((l) => [l.input.id, l]));
    const warnings: Record<string, unknown>[] = [
        ...priced.unavailable.map((u) => ({ itemId: u.itemId, reason: "FOOD_UNAVAILABLE", message: u.message })),
        ...rows.flatMap((r) => {
            const line = byId.get(r.id);
            const now = line && fromCents(line.unitCents);
            return now && now !== r.unitPrice ? [{ itemId: r.id, reason: "PRICE_CHANGED", oldUnitPrice: r.unitPrice, newUnitPrice: now }] : [];
        }),
        ...(priced.deliveryError ? [{ reason: "OUT_OF_ZONE", message: priced.deliveryError }] : []),
        ...(priced.couponError ? [{ reason: "COUPON_INVALID", message: priced.couponError }] : []),
    ];
    return { ...(await presentCart(cart, rows, priced, lang)), warnings };
};

const lineValues = (cartId: string, line: PricedLine, sort: number) => ({
    id: line.input.id, cartId, foodId: line.food.id, quantity: line.input.quantity, weight: line.weight,
    variations: line.input.variations, addons: line.input.addons, noteItemIds: line.input.noteItemIds, note: line.input.note || null,
    unitPrice: fromCents(line.unitCents), sort,
});
export const cartTotals = (priced: PricedCart) => ({
    itemsCount: priced.lines.reduce((t, l) => t + l.input.quantity, 0), totalAmount: fromCents(priced.total),
});

// POST /carts
export const createCart = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    await requireOpenSession(cashier);
    const { orderType, groupModuleId, couponCode, items, customerId, addressId } = req.body;
    const head = {
        restaurantId: cashier.restaurantId, branchId: cashier.branchId, orderType,
        groupModuleId: groupModuleId || null, couponCode: couponCode || null, userId: customerId || null, addressId: addressId || null,
    } as const;
    await checkParty(cashier, head);
    const priced = await price(head, items.map(newLineInput));

    const id = uuidv4();
    await runPosTx(async (tx) => {
        await tx.insert(posCarts).values({ id, ...head, cashierManId: cashier.id, ...cartTotals(priced) });
        if (priced.lines.length) await tx.insert(posCartItems).values(priced.lines.map((l, i) => lineValues(id, l, i)));
    });
    return SuccessResponse(res, { message: "Cart created", data: await loadView(id, priced, extractLang(req)) }, 201);
};

/** Names and choices of priced lines, for the check and the kitchen ticket. */
export const printItems = (lines: PricedLine[], lang: Language): PrintItem[] => lines.map((l) => ({
    name: getLocalizedName(l.food, lang), quantity: l.input.quantity, weight: l.weight, weightUnit: l.food.row.weight_unit,
    lineTotal: fromCents(l.lineCents), note: lineNote(l, lang),
    variations: l.options.map((o) => ({ name: getLocalizedName(o.variation, lang), option: getLocalizedName(o, lang) })),
    addons: l.addons.map((a) => ({ name: getLocalizedName(a, lang), quantity: a.quantity })),
}));

/** The choices of a line in one fixed form, to see if they changed. */
const choicesOf = (l: CartLineInput) => JSON.stringify([
    l.weight === null ? null : Number(l.weight), l.variations.flatMap((v) => v.optionIds.map((o) => `${v.variationId}:${o}`)).sort(),
    l.addons.map((a) => `${a.addonId}:${a.quantity}`).sort(), [...l.noteItemIds].sort(), l.note || null,
]);

/** What the kitchen must stop: sent lines that were removed, or have a smaller quantity. */
const findVoids = (before: CartLineInput[], after: CartLineInput[]) => before.filter((l) => l.sent).flatMap((old) => {
    const now = after.find((l) => l.id === old.id);
    if (now && (now.quantity > old.quantity || choicesOf(now) !== choicesOf(old))) {
        throw new ConflictError("This item is already in the kitchen. Add the change as a new item", { reason: "ITEM_ALREADY_SENT", itemId: old.id });
    }
    const quantity = old.quantity - (now?.quantity ?? 0);
    return quantity > 0 ? [{ line: old, quantity }] : [];
});

const buildVoidJob = (cart: PosCart, voids: ReturnType<typeof findVoids>, reason: string, lang: Language) => buildCartKitchenJob(
    db, { ...cart, label: cartLabel(cart.holdNumber) },
    voids.flatMap(({ line, quantity }) => printItems([{ ...line.sent!, input: { ...line, quantity }, unitCents: 0, lineCents: 0 }], lang)),
    { reason, voids: voids.map(({ line, quantity }) => ({ id: line.id, quantity })) },
);

// PUT /carts/:id — items هي القائمة الكاملة
export const updateCart = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    await requireOpenSession(cashier);
    const lang = extractLang(req);
    const { version, items, groupModuleId, couponCode, customerId, addressId, voidReason } = req.body;

    const cart = await findCart(cashier, req.params.id);
    assertUsable(cart);
    const changed = async () => {
        const latest = await findCart(cashier, cart.id);
        assertUsable(latest);
        return new ConflictError("Another terminal changed this cart", { reason: "CART_CHANGED", cart: await reviewCart(latest, lang) });
    };
    if (version !== cart.version) throw await changed();

    const rows = await loadLines(db, cart.id);
    let lines = rows.map(toInput);
    if (items) {
        const current = new Map(lines.map((l) => [l.id, l]));
        lines = items.map((item: any) => {
            if (!item.id) return newLineInput(item);
            const old = current.get(item.id);
            if (!old) throw new BadRequest(`Line ${item.id} is not in this cart, or is sent twice`);
            current.delete(item.id);
            if (item.foodId && item.foodId !== old.foodId) throw new BadRequest("A line can't change its product. Remove it and add a new line");
            return {
                ...old, quantity: item.quantity ?? old.quantity,
                weight: item.weight === undefined ? old.weight : item.weight === null ? null : String(item.weight),
                variations: item.variations ?? old.variations, addons: item.addons ?? old.addons,
                noteItemIds: item.noteItemIds ?? old.noteItemIds, note: item.note === undefined ? old.note : item.note || null,
            };
        });
    }
    const voids = findVoids(rows.map(toInput), lines);
    if (voids.length) {
        assertCashierPermission(cashier, "pos.order.void");
        if (!voidReason) throw new BadRequest("voidReason is required to remove an item that is in the kitchen", { reason: "VOID_REASON_REQUIRED" });
    }
    // الأصناف المرسلة لها سعر المنصة وقت الإرسال
    if (groupModuleId !== undefined && (groupModuleId || null) !== cart.groupModuleId && lines.some((l) => l.sent)) {
        throw new ConflictError("The platform can't change after items were sent to the kitchen", { reason: "ITEM_ALREADY_SENT" });
    }
    const orderType: PosCart["orderType"] = req.body.orderType ?? cart.orderType;
    const userId: string | null = customerId === undefined ? cart.userId : customerId;
    // عميل آخر أو نوع آخر: العنوان القديم لا يخصه
    const keepAddress = orderType === "delivery" && userId === cart.userId;
    const head = {
        orderType, userId, addressId: addressId !== undefined ? addressId : keepAddress ? cart.addressId : null,
        groupModuleId: groupModuleId === undefined ? cart.groupModuleId : groupModuleId,
        couponCode: couponCode === undefined ? cart.couponCode : couponCode || null,
    };
    if (head.userId !== cart.userId || head.addressId !== cart.addressId) await checkParty(cashier, head);
    const priced = await price({ ...cart, ...head }, lines);

    const saved = await runPosTx(async (tx) => {
        const locked = await lockCart(tx, cart.id);
        if (locked.version !== version) return false;
        const kept = new Set(priced.lines.map((l) => l.input.id));
        const old = new Set(rows.map((r) => r.id));
        for (const r of rows) {
            if (!kept.has(r.id)) await tx.update(posCartItems).set({ removedAt: new Date() }).where(eq(posCartItems.id, r.id));
        }
        for (const { line, quantity } of voids) {
            await tx.update(posCartItems).set({ voidedQuantity: sql`${posCartItems.voidedQuantity} + ${quantity}`, voidReason })
                .where(eq(posCartItems.id, line.id));
        }
        for (const [i, line] of priced.lines.entries()) {
            const values = lineValues(cart.id, line, i);
            if (old.has(line.input.id)) await tx.update(posCartItems).set(values).where(eq(posCartItems.id, line.input.id));
            else await tx.insert(posCartItems).values(values);
        }
        await tx.update(posCarts).set({ ...head, ...cartTotals(priced), status: "active", expiresAt: null, version: version + 1 })
            .where(eq(posCarts.id, cart.id));
        return true;
    });
    if (!saved) throw await changed();
    if (cart.status === "held" || cart.orderStatus) notifyCart({ ...cart, status: "active", version: version + 1 });
    return SuccessResponse(res, {
        message: "Cart updated",
        data: {
            ...(await loadView(cart.id, priced, lang)),
            ...(voids.length ? { printJobs: [await buildVoidJob(cart, voids, voidReason, lang)] } : {}),
        },
    });
};

// GET /carts/held?search&page&limit — ومعها السلال المرسلة للمطبخ ولم تُدفع، حتى لو لم تُحجز
export const getHeldCarts = async (req: Request, res: Response) => {
    const { branchId } = getCashier(res);
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const search = String(req.query.search ?? "").trim();
    const number = /^(?:h-?)?0*(\d{1,9})$/i.exec(search)?.[1];

    const where = and(
        eq(posCarts.branchId, branchId),
        or(
            and(eq(posCarts.status, "held"), or(isNull(posCarts.expiresAt), gt(posCarts.expiresAt, new Date()))),
            and(eq(posCarts.status, "active"), isNotNull(posCarts.orderStatus)),
        ),
        search ? or(like(posCarts.holdLabel, `%${search}%`), number ? eq(posCarts.holdNumber, Number(number)) : undefined,
            /^#?\d{1,9}$/.test(search) ? eq(posCarts.dailyOrderNumber, Number(search.replace("#", ""))) : undefined) : undefined,
    );
    const [[{ n }], rows] = await Promise.all([
        db.select({ n: count() }).from(posCarts).where(where),
        db.select({ cart: posCarts, heldBy: cashierMen.name, customerName: users.name, customerPhone: users.phone }).from(posCarts)
            .leftJoin(users, eq(users.id, posCarts.userId))
            .leftJoin(cashierMen, eq(cashierMen.id, posCarts.heldBy)).where(where)
            .orderBy(desc(sql`COALESCE(${posCarts.heldAt}, ${posCarts.updatedAt})`), desc(posCarts.id)).limit(limit).offset((page - 1) * limit),
    ]);
    return SuccessResponse(res, {
        message: "Held carts fetched successfully",
        data: rows.map(({ cart, heldBy, customerName, customerPhone }) => ({
            id: cart.id, label: cartLabel(cart.holdNumber), holdLabel: cart.holdLabel, status: cart.status,
            orderStatus: cart.orderStatus, dailyOrderNumber: cart.dailyOrderNumber, orderType: cart.orderType,
            groupModuleId: cart.groupModuleId, itemsCount: cart.itemsCount, totalAmount: cart.totalAmount, heldAt: cart.heldAt, heldBy,
            customer: cart.userId ? { id: cart.userId, name: customerName, phone: customerPhone } : null,
        })),
        pagination: { page, limit, totalItems: n, totalPages: Math.ceil(n / limit) },
    });
};

// GET /carts/:id — لا يغير شيئاً في السلة
export const getCart = async (req: Request, res: Response) => {
    const cart = await findCart(getCashier(res), req.params.id);
    return SuccessResponse(res, { message: "Cart fetched successfully", data: await reviewCart(cart, extractLang(req)) });
};

// POST /carts/:id/hold  { holdLabel? }
export const holdCart = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    await findCart(cashier, req.params.id);

    // صف الفرع مقفول: سلتان لا تأخذان نفس الرقم
    const cart = await runOpeningTx(cashier.branchId, async (tx) => {
        const locked = await lockCart(tx, req.params.id);
        assertUsable(locked);
        if (locked.itemsCount === 0) throw new ConflictError("The cart is empty", { reason: "CART_EMPTY" });

        let holdNumber = locked.holdNumber;
        const now = new Date();
        const taken = new Set((await tx.select({ n: posCarts.holdNumber, id: posCarts.id }).from(posCarts).where(and(
            eq(posCarts.branchId, locked.branchId), isNotNull(posCarts.holdNumber),
            or(eq(posCarts.status, "active"), and(eq(posCarts.status, "held"), or(isNull(posCarts.expiresAt), gt(posCarts.expiresAt, now)))),
            // سلة نشطة منسية لا تحجز رقمها للأبد
            gt(posCarts.updatedAt, new Date(now.getTime() - 24 * 3600_000)),
        ))).filter((r) => r.id !== locked.id).map((r) => r.n));
        if (holdNumber === null || taken.has(holdNumber)) {
            holdNumber = 1;
            while (taken.has(holdNumber)) holdNumber++;
        }
        const changes = {
            status: "held" as const, holdNumber, holdLabel: req.body.holdLabel || locked.holdLabel, heldAt: now, heldBy: cashier.id,
            // أكل يتحضر: لا تنتهي وحدها
            expiresAt: locked.orderStatus ? null : new Date(now.getTime() + HOLD_HOURS * 3600_000), version: locked.version + 1,
        };
        await tx.update(posCarts).set(changes).where(eq(posCarts.id, locked.id));
        return { ...locked, ...changes };
    });
    notifyCart(cart);
    return SuccessResponse(res, {
        message: "Cart held",
        data: {
            id: cart.id, label: cartLabel(cart.holdNumber), holdLabel: cart.holdLabel, status: cart.status, orderStatus: cart.orderStatus,
            version: cart.version, heldAt: cart.heldAt, expiresAt: cart.expiresAt,
        },
    });
};

// DELETE /carts/:id  { reason? }
export const abandonCart = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    await findCart(cashier, req.params.id);
    const { cart, sent } = await runPosTx(async (tx) => {
        const locked = await lockCart(tx, req.params.id);
        assertUsable(locked);
        const sent = (await loadLines(tx, locked.id)).filter((r) => r.sentAt).map(toInput);
        // أكل اتحضر ولم يُدفع: مثل إلغاء طلب
        if (locked.orderStatus) {
            assertCashierPermission(cashier, "pos.order.cancel");
            if (!req.body.reason) throw new BadRequest("reason is required: this cart is in the kitchen", { reason: "VOID_REASON_REQUIRED" });
        }
        const changes = { status: "abandoned" as const, abandonReason: req.body.reason || null, version: locked.version + 1 };
        await tx.update(posCarts).set(changes).where(eq(posCarts.id, locked.id));
        return { cart: { ...locked, ...changes }, sent };
    });
    notifyCart(cart);
    const printJobs = sent.length ? [await buildVoidJob(cart, findVoids(sent, []), cart.abandonReason!, extractLang(req))] : [];
    return SuccessResponse(res, { message: "Cart abandoned", data: { id: cart.id, status: cart.status, printJobs } });
};

// POST /carts/:id/print-check
export const printCheck = async (req: Request, res: Response) => {
    const cart = await findCart(getCashier(res), req.params.id);
    assertUsable(cart);
    const lang = extractLang(req);
    const priced = await price(cart, (await loadLines(db, cart.id)).map(toInput));
    if (!priced.lines.length) throw new ConflictError("The cart is empty", { reason: "CART_EMPTY" });

    const job = await buildCheckJob(db, { ...cart, label: cartLabel(cart.holdNumber) }, printItems(priced.lines, lang), {
        subtotal: fromCents(priced.subtotal), discountAmount: fromCents(priced.discount),
        taxAmount: fromCents(priced.tax), deliveryFee: fromCents(priced.deliveryFee), totalAmount: fromCents(priced.total),
    });
    return SuccessResponse(res, { message: "Check ready to print", data: { printJobs: [job] } });
};

// GET /carts/:id/receipt?lang=ar|en — نفس ورقة print-check، PDF بتصميم فاتورة الأدمن
export const getCartReceipt = async (req: Request, res: Response) => {
    const cart = await findCart(getCashier(res), req.params.id);
    assertUsable(cart);
    const priced = await price(cart, (await loadLines(db, cart.id)).map(toInput));
    if (!priced.lines.length) throw new ConflictError("The cart is empty", { reason: "CART_EMPTY" });
    sendReceipt(res, await cartReceipt(cart, priced, await loadView(cart.id, priced, "en"), req.query.lang));
};

// GET /carts/:id/kitchen-receipt?round= | ?void= — ورقة المطبخ PDF بدون أسعار، حتى بعد الدفع أو الإلغاء
export const getCartKitchenReceipt = async (req: Request, res: Response) => {
    const cart = await findCart(getCashier(res), req.params.id);
    sendReceipt(res, await cartKitchenReceipt(cart, cartLabel(cart.holdNumber), req.query as KitchenQuery));
};

const checkoutAnswer = async (order: OrderRow, cartId: string, lang: Language) => {
    const view = await presentOrder(db, order, lang);
    // ما وصل المطبخ قبل الدفع لا يُطبع مرة ثانية
    const before = Math.max(0, ...(await loadLines(db, cartId)).map((r) => r.round ?? 0));
    const added = view.items.filter((i) => (i.round ?? 0) > before);
    const printJobs = before ? [
        ...(added.length ? [await buildKitchenJob(db, order, view, added, { round: before + 1 })] : []),
        ...(await buildOrderJobs(db, order, view, ["receipt"])),
    ] : await buildOrderJobs(db, order, view, ["kitchen", "receipt"]);
    return {
        cartId, order: view,
        change: fromCents(view.payments.reduce((t, p) => t + toCents(p.change), 0)),
        printJobs,
    };
};

const findByKey = async (conn: DbTx | typeof db, key: string, hash: string) => {
    const [order] = await conn.select(posOrderColumns).from(orders).leftJoin(posOrderDetails, posDetailsJoin).where(eq(orders.idempotencyKey, key)).limit(1);
    if (order && order.posRequestHash !== hash) throw keyConflict();
    return order;
};

// POST /carts/:id/checkout  { expectedTotal, payments }
export const checkoutCart = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    const lang = extractLang(req);
    const key = readIdempotencyKey(req, cashier);
    const expected = toCents(req.body.expectedTotal, "expectedTotal");
    const payments = parsePayments(req.body.payments);
    const cart = await findCart(cashier, req.params.id);
    const hash = hashRequest({ cartId: cart.id, expected, payments });

    // نفس الطلب مرة أخرى (انقطاع نت): نفس الرد بدون تحصيل ثاني
    const repeated = await findByKey(db, key, hash);
    if (repeated) return SuccessResponse(res, { message: "Order already created", data: await checkoutAnswer(repeated, cart.id, lang) });

    assertUsable(cart);
    const sessionId = await pickSession(req, cashier);
    const isDelivery = cart.orderType === "delivery";
    if (isDelivery && !cart.userId) throw unprocessable("Choose the customer first", "CUSTOMER_REQUIRED");
    if (isDelivery && !cart.addressId) throw unprocessable("Choose the delivery address first", "ADDRESS_REQUIRED");
    const customer = cart.userId ? await findCustomer(db, cart.restaurantId, cart.userId) : null;
    if (customer) await assertNotBlocked(db, cart.restaurantId, customer);
    const rows = await loadLines(db, cart.id);
    const priced = await price(cart, rows.map(toInput));
    const { platform, address, zone } = priced;
    if (isDelivery && (!address || !zone)) throw unprocessable("Choose the delivery address first", "ADDRESS_REQUIRED");
    if (!priced.lines.length) throw new ConflictError("The cart is empty", { reason: "CART_EMPTY" });
    if (priced.total !== expected) {
        throw new ConflictError(`The total is now ${fromCents(priced.total)}`, {
            reason: "PRICE_CHANGED", totalAmount: fromCents(priced.total), cart: await reviewCart(cart, lang),
        });
    }

    const isDue = !!platform?.due;
    const paid = payments.reduce((t, p) => t + p.cents, 0);
    if (isDue && paid) throw new BadRequest("This platform pays later. Send no payments", { reason: "PLATFORM_PAYS_LATER" });
    // توصيل بدون دفع = كاش عند الاستلام. الدفع يكون كله أو لا شيء، فالسائق يحصّل الإجمالي
    const onDelivery = isDelivery && paid === 0 && priced.total > 0;
    if (!isDue && !onDelivery && paid < priced.total) {
        throw unprocessable(`${fromCents(priced.total - paid)} is still to be paid`, "PAYMENT_REQUIRED", { totalAmount: fromCents(priced.total), paidAmount: fromCents(paid) });
    }
    if (!isDue && paid > priced.total) {
        throw unprocessable("The payments are more than the total. Send extra cash as tendered", "PAYMENT_EXCEEDS_BALANCE", { totalAmount: fromCents(priced.total) });
    }

    const [[settings], [branch]] = await Promise.all([
        db.select().from(restaurantSettings).where(eq(restaurantSettings.restaurantId, cart.restaurantId)).limit(1),
        db.select().from(branches).where(eq(branches.id, cart.branchId)).limit(1),
    ]);
    const lastRound = Math.max(0, ...rows.map((r) => r.round ?? 0));
    // السلة كانت في المطبخ: الطلب يكمل من نفس الحالة، والأصناف الجديدة جولة أخرى
    const kitchen = lastRound ? rows.some((r) => !r.round) ? "preparing" as const : null : "accepted" as const;
    const orderId = uuidv4();
    const result = await runPosTx(async (tx) => {
        const session = await lockSession(tx, sessionId, cart.branchId);
        const again = await findByKey(tx, key, hash);
        if (again) return { order: again, created: false };
        const locked = await lockCart(tx, cart.id);
        assertUsable(locked);
        if (locked.version !== cart.version) throw new ConflictError("Another terminal changed this cart", { reason: "CART_CHANGED" });

        // عداد الكوبون يزيد فقط لو لم يصل للحد، حتى مع طلبين في نفس اللحظة
        if (priced.coupon) {
            const [used] = await tx.update(coupons).set({ usedCount: sql`COALESCE(${coupons.usedCount}, 0) + 1` }).where(and(
                eq(coupons.id, priced.coupon.id),
                or(isNull(coupons.usageLimit), eq(coupons.usageLimit, 0), sql`COALESCE(${coupons.usedCount}, 0) < ${coupons.usageLimit}`),
            ));
            if (used.affectedRows !== 1) throw unprocessable("This coupon reached its usage limit", "COUPON_INVALID");
            // صف الكوبون مقفول الآن، فالعد لا يتغير تحتنا
            const limit = couponUserLimit(priced.coupon);
            if (limit && (!customer || (await countCouponUses(tx, priced.coupon.id, customer.id)) >= limit)) {
                throw unprocessable("This customer already used this coupon", "COUPON_INVALID");
            }
        }
        await countDiscountUse(tx, priced.discountIds);

        const now = new Date();
        const daily = locked.dailyOrderNumber ?? await getNextDailyOrderNumber(tx, cart.restaurantId, settings, now, "pos");
        const percentage = priced.coupon?.discountType === "percentage";
        await insertPosOrder(tx, {
            id: orderId,
            orderNumber: `POS-${orderId.replace(/-/g, "").slice(0, 12).toUpperCase()}`,
            idempotencyKey: key,
            userId: customer?.id ?? null, restaurantId: cart.restaurantId, branchId: cart.branchId, orderSource: "pos", orderType: cart.orderType,
            subtotal: fromCents(priced.subtotal),
            discountAmount: fromCents(priced.discount),
            ...(priced.coupon ? {
                couponId: priced.coupon.id, couponCode: priced.coupon.code, discountSource: "coupon" as const,
                ...(priced.coupon.discountType === "free_delivery" ? {} : {
                    discountType: percentage ? "percentage" as const : "fixed_amount" as const, discountValue: priced.coupon.discountValue,
                }),
            } : {}),
            ...(address && zone ? {
                addressId: address.id, zoneId: zone.id, deliveryFee: fromCents(priced.deliveryFee),
                shippingAddress: {
                    ...presentAddress(address), building: address.number, location: address.location, fulladdress: address.fulladdress,
                    phone: customer!.phone, addressZoneId: zone.zoneId, restaurantZoneId: zone.id,
                    addressZoneName: zone.zone.name, addressZoneNameAr: zone.zone.nameAr,
                } as any,
            } : {}),
            // تطبيق السائق وتقارير الكاش يعرفون الدفع عند الاستلام من هنا
            paymentMethod: onDelivery ? await findCashPaymentMethodId(tx) : null,
            taxAmount: fromCents(priced.tax), includedTaxAmount: fromCents(priced.includedTax), taxDetails: priced.taxLines,
            totalAmount: fromCents(priced.total),
            status: lastRound ? "preparing" : "accepted", statusChangedAt: now, paymentStatus: isDue || onDelivery ? null : "paid",
            dailyOrderNumber: daily, durationOrderPreparing: (isDelivery ? settings?.maxDeliveryTime : settings?.maxTakeAwayTime) ?? 25,
            branchSnapshot: branchSnapshotOf(branch),
            createdAt: now,
        }, {
            posStatus: kitchen ?? locked.orderStatus ?? "preparing", posPaymentStatus: isDue ? "due" : onDelivery ? "unpaid" : "paid",
            posSessionId: session.id, cashierManId: cashier.id, groupModuleId: platform?.id ?? null, isPlatformDue: isDue, posRequestHash: hash,
        });
        if (priced.coupon && customer) {
            await tx.insert(couponUsages).values({
                id: uuidv4(), couponId: priced.coupon.id, userId: customer.id, orderId,
                discountAmount: fromCents(priced.coupon.discountType === "free_delivery" ? priced.fullDeliveryFee : priced.discount),
            });
        }
        const byId = new Map(rows.map((r) => [r.id, r]));
        await insertOrderItems(tx, orderId, priced.lines, lastRound ? (id) => {
            const row = byId.get(id)!;
            return { round: row.round ?? lastRound + 1, sentAt: row.sentAt ?? now, voidedQuantity: row.voidedQuantity };
        } : undefined);
        await savePayments(tx, { session, orderId, cashierManId: cashier.id, payments });
        await tx.update(posCarts).set({ status: "converted", orderId, version: locked.version + 1 }).where(eq(posCarts.id, cart.id));
        const [order] = await tx.select(posOrderColumns).from(orders).innerJoin(posOrderDetails, posDetailsJoin).where(eq(orders.id, orderId));
        return { order, created: true };
    }).catch((err: any) => {
        // نفس المفتاح من جلستين في نفس اللحظة
        const cause = err?.cause ?? err;
        throw cause?.code === "ER_DUP_ENTRY" && /idempotency/i.test(cause.sqlMessage ?? "") ? keyConflict() : err;
    });

    const { order, created } = result;
    if (created) {
        notifyCart({ ...cart, status: "converted", version: cart.version + 1 });
        notifyPosBranch(cart.branchId, SOCKET_EVENTS.POS_ORDER_CREATED, {
            id: order.id, orderNumber: order.orderNumber, dailyOrderNumber: order.dailyOrderNumber, orderType: order.orderType, source: "pos",
        });
    }
    return SuccessResponse(res, {
        message: created ? "Order created" : "Order already created", data: await checkoutAnswer(order, cart.id, lang),
    }, created ? 201 : 200);
};
