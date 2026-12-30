import { Request, Response } from "express";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../../models/connection";
import { orderItems, posCartItems, posCarts, restaurantSettings } from "../../models/schema";
import { ConflictError } from "../../Errors";
import { SuccessResponse } from "../../utils/response";
import { getCashier } from "../../middlewares/cashierAuth";
import { getNextDailyOrderNumber } from "../../helpers/getNextDailyOrderNumber";
import { extractLang } from "../../helpers/localization.helper";
import { fromCents } from "../../helpers/money.helper";
import { loadItems, lockDineIn, notifyDineIn } from "../../helpers/posDineIn.helper";
import {
    buildCartKitchenJob, buildKitchenJob, buildOrderJobs, lockPosOrder, notifyPosOrder, orderStatus, presentOrder, requireOpenSession,
} from "../../helpers/posOrder.helper";
import { updatePosOrder } from "../../helpers/posOrderDetails.helper";
import { toSentLine, unprocessable } from "../../helpers/posPricing.helper";
import { runPosTx } from "../../helpers/posSession.helper";
import { notifyPosBranch } from "../../services/socket/socketService";
import { SOCKET_EVENTS } from "../../services/socket/socketEvents";
import {
    assertUsable, cartLabel, cartTotals, findCart, loadLines, loadView, lockCart, notifyCart, price, printItems, toInput,
} from "./carts";
import { changeStatus } from "./orders";

/** These routes take the id of an order, or of a cart that is not paid yet. */
const isCart = async (req: Request, res: Response) => {
    const [cart] = await db.select({ id: posCarts.id }).from(posCarts)
        .where(and(eq(posCarts.id, req.params.id), eq(posCarts.branchId, getCashier(res).branchId))).limit(1);
    return !!cart;
};

const nothingToSend = () => new ConflictError("There is nothing new to send", { reason: "NOTHING_TO_SEND" });

const sendCart = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    const lang = extractLang(req);
    await requireOpenSession(cashier);
    const cart = await findCart(cashier, req.params.id);
    assertUsable(cart);
    const rows = await loadLines(db, cart.id);
    if (!rows.length) throw new ConflictError("The cart is empty", { reason: "CART_EMPTY" });
    const fresh = new Set(rows.filter((r) => !r.sentAt).map((r) => r.id));
    if (!fresh.size) throw nothingToSend();
    // كوبون منتهي أو منطقة مقفولة لا يمنع التحضير، الدفع هو من يرفضهما
    const priced = await price(cart, rows.map(toInput), true);
    const [stopped] = priced.unavailable;
    if (stopped) throw unprocessable(stopped.message, "FOOD_UNAVAILABLE", { itemId: stopped.itemId });

    const [settings] = await db.select().from(restaurantSettings).where(eq(restaurantSettings.restaurantId, cart.restaurantId)).limit(1);
    const lines = priced.lines.filter((l) => fresh.has(l.input.id));
    const round = Math.max(0, ...rows.map((r) => r.round ?? 0)) + 1;
    const saved = await runPosTx(async (tx) => {
        const locked = await lockCart(tx, cart.id);
        assertUsable(locked);
        if (locked.version !== cart.version) throw new ConflictError("Another terminal changed this cart", { reason: "CART_CHANGED" });
        const now = new Date();
        const changes = {
            orderStatus: "preparing" as const, version: locked.version + 1, ...cartTotals(priced),
            dailyOrderNumber: locked.dailyOrderNumber ?? await getNextDailyOrderNumber(tx, cart.restaurantId, settings, now, "pos"),
            // أكل يتحضر: السلة لا تنتهي وحدها، إما تُدفع أو تُلغى بسبب
            expiresAt: null,
        };
        for (const line of lines) {
            await tx.update(posCartItems).set({
                round, sentAt: now, sentLine: toSentLine(line, priced.discountIds), unitPrice: fromCents(line.unitCents),
            }).where(eq(posCartItems.id, line.input.id));
        }
        await tx.update(posCarts).set(changes).where(eq(posCarts.id, cart.id));
        return { ...locked, ...changes };
    });

    const job = await buildCartKitchenJob(db, { ...saved, label: cartLabel(saved.holdNumber) }, printItems(lines, lang), { round });
    notifyPosBranch(cart.branchId, SOCKET_EVENTS.POS_KITCHEN_ROUND, { cartId: cart.id, round, printerIds: job.printerId ? [job.printerId] : [] });
    notifyCart(saved);
    const view = await loadView(cart.id, priced, lang);
    return SuccessResponse(res, {
        message: `Round ${round} sent`,
        data: {
            cartId: cart.id, orderId: null, status: saved.status, orderStatus: saved.orderStatus, dailyOrderNumber: saved.dailyOrderNumber,
            version: saved.version, round, items: view.items.filter((i) => fresh.has(i.id)), printJobs: [job],
        },
    });
};

const sendOrder = async (req: Request, res: Response) => {
    const { branchId } = getCashier(res);
    const { order, round, ids } = await runPosTx(async (tx) => {
        const order = await lockPosOrder(tx, branchId, req.params.id);
        const now = new Date();
        const start = { status: "preparing" as const, statusChangedAt: now };
        if (order.orderType !== "dine_in") {
            // ورقته خرجت مع الـ checkout: هذه تبدأ التحضير، والورقة نسخة
            if (order.posStatus === "preparing" || order.posStatus === "ready") throw nothingToSend();
            if (order.posStatus !== "accepted") {
                throw new ConflictError(`This order is ${order.posStatus}`, { reason: "INVALID_TRANSITION", status: order.posStatus });
            }
            const changes = { ...start, posStatus: "preparing" as const };
            await updatePosOrder(tx, order.id, changes);
            return { order: { ...order, ...changes }, round: 1, ids: null };
        }

        await lockDineIn(tx, branchId, order.id);
        const items = await loadItems(tx, order.id);
        const ids = items.filter((i) => !i.sentAt).map((i) => i.id);
        if (!ids.length) throw nothingToSend();
        const round = Math.max(0, ...items.map((i) => i.round ?? 0)) + 1;
        await tx.update(orderItems).set({ round, sentAt: now }).where(inArray(orderItems.id, ids));
        const changes = order.status === "preparing" ? {} : start;
        if (order.status !== "preparing") await updatePosOrder(tx, order.id, changes);
        return { order: { ...order, ...changes }, round, ids };
    });
    const data = await presentOrder(db, order, extractLang(req));
    const items = ids ? data.items.filter((i) => ids.includes(i.id)) : data.items;
    const [job] = ids ? [await buildKitchenJob(db, order, data, items, { round })] : await buildOrderJobs(db, order, data, ["kitchen"]);
    if (!ids) {
        job.lines.unshift({ text: "COPY", bold: true, size: 2 });
        job.pdfUrl += "?copy=1";
    }
    if (ids) notifyPosBranch(branchId, SOCKET_EVENTS.POS_KITCHEN_ROUND, { orderId: order.id, round, printerIds: job.printerId ? [job.printerId] : [] });
    if (ids) notifyDineIn(order);
    else notifyPosOrder(order);
    return SuccessResponse(res, {
        message: ids ? `Round ${round} sent` : "The kitchen started this order",
        data: { cartId: null, orderId: order.id, orderStatus: orderStatus(order), round, items, printJobs: [job] },
    });
};

// POST /orders/:id/send-to-kitchen — رقم طلب، أو سلة لم تُدفع بعد
export const sendToKitchen = async (req: Request, res: Response) => ((await isCart(req, res)) ? sendCart : sendOrder)(req, res);

// PATCH /orders/:id/status  { status } — السلة المرسلة للمطبخ: preparing أو ready فقط
export const changeOrderOrCartStatus = async (req: Request, res: Response) => {
    if (!(await isCart(req, res))) return changeStatus(req, res);
    const { status } = req.body;
    const cart = await runPosTx(async (tx) => {
        const locked = await lockCart(tx, req.params.id);
        assertUsable(locked);
        if (!locked.orderStatus) throw new ConflictError("Send the cart to the kitchen first", { reason: "INVALID_TRANSITION", status: null });
        if (locked.orderStatus !== "preparing" || status !== "ready") {
            throw new ConflictError(status === "ready" || status === "preparing" ? `This cart is already ${locked.orderStatus}` : "This cart is not paid yet. Check it out first", {
                reason: "INVALID_TRANSITION", status: locked.orderStatus, next: locked.orderStatus === "preparing" ? "ready" : null,
            });
        }
        // version لا تتغير: محتوى السلة كما هو، والكاشير قد يكون في شاشة الدفع
        await tx.update(posCarts).set({ orderStatus: "ready" }).where(eq(posCarts.id, locked.id));
        return { ...locked, orderStatus: "ready" as const };
    });
    notifyCart(cart);
    return SuccessResponse(res, { message: "Cart status changed", data: { id: cart.id, cartId: cart.id, status: cart.orderStatus } });
};
