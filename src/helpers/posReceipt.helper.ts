import type { Response } from "express";
import { asc, eq } from "drizzle-orm";
import { db } from "../models/connection";
import { branches, cashierMen, groupModules, posCartItems, restaurants, type PosCart } from "../models/schema";
import { NotFound } from "../Errors";
import { buildOrderReceiptPDF, type OrderReceiptData } from "../services/orderReceiptPdfService";
import { fromCents } from "./money.helper";
import { priceToCents } from "./posCatalog.helper";
import { describeLine, loadOrderParts, parseJson, presentOrder, type OrderRow, tableLabel } from "./posOrder.helper";
import type { PricedCart, SentLine } from "./posPricing.helper";

/*
 * The paper of a POS order in the design of the admin receipt (orderReceiptPdfService).
 * Arabic unless lang=en, like the admin receipt.
 */

type Names = { name: string | null; nameAr?: string | null };
export const texts = (lang: unknown) => {
    const isAr = String(lang ?? "").trim().toLowerCase() !== "en";
    const t = (ar: string, en: string) => (isAr ? ar : en);
    return { isAr, t, pick: (n: Names | undefined | null) => (n ? (isAr ? n.nameAr || n.name : n.name || n.nameAr) : null) ?? "" };
};
const num = (value: string | null | undefined) => Number(value ?? 0) || 0;
/** null hides the row: a takeaway has no delivery fee to show. */
const orNull = (value: string | null | undefined) => num(value) || null;
const weightText = (weight: string | null, unit: string | null) => (weight ? ` (${Number(weight)} ${unit ?? "kg"})` : "");

const TYPES: Record<string, [string, string]> = { delivery: ["ديليفري", "Delivery"], takeaway: ["تيك اواي", "Takeaway"], dine_in: ["صاله", "Dine-in"] };

export const orderTypeName = (type: string, t: (ar: string, en: string) => string) => (TYPES[type] ? t(...TYPES[type]) : type);

/** branchId null = a report of all branches. */
export const loadNames = async (restaurantId: string, branchId: string | null, lang: unknown) => {
    const { t, pick } = texts(lang);
    const [[restaurant], [branch]] = await Promise.all([
        db.select({ name: restaurants.name, nameAr: restaurants.nameAr }).from(restaurants).where(eq(restaurants.id, restaurantId)).limit(1),
        branchId ? db.select({ name: branches.name, nameAr: branches.nameAr }).from(branches).where(eq(branches.id, branchId)).limit(1) : Promise.resolve([]),
    ]);
    return { restaurantName: pick(restaurant), branchName: branchId ? pick(branch) : t("كل الفروع", "All branches") };
};

type Source = { restaurantId: string; branchId: string | null; orderType: string | null; groupModuleId: string | null };
const loadHead = async (from: Source, lang: unknown, at: Date) => {
    const { t, isAr } = texts(lang);
    const [names, [platform]] = await Promise.all([
        loadNames(from.restaurantId, from.branchId, lang),
        from.groupModuleId
            ? db.select({ name: groupModules.groupName }).from(groupModules).where(eq(groupModules.id, from.groupModuleId)).limit(1) : Promise.resolve([]),
    ]);
    return {
        // "Takeaway - Talabat" when a platform sent the order
        isAr, ...names, orderType: [orderTypeName(String(from.orderType), t), platform?.name].filter(Boolean).join(" - "),
        date: new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit" }).format(at),
        time: at.toLocaleTimeString("en-US", { timeZone: "Africa/Cairo", hour: "2-digit", minute: "2-digit" }),
    };
};

const readAddress = (a: Record<string, any> | null, lang: unknown): OrderReceiptData["address"] => a && {
    zone: texts(lang).pick({ name: a.addressZoneName ?? a.zoneName, nameAr: a.addressZoneNameAr ?? a.zoneNameAr }),
    street: String(a.street ?? ""), building: String(a.building ?? a.number ?? ""), floor: String(a.floor ?? ""),
    apartment: String(a.apartment ?? ""), landmark: String(a.landmark ?? ""), full: String(a.fulladdress ?? ""),
};

/** checkId: one part of a split bill. */
export const orderReceipt = async (order: OrderRow, lang: unknown, checkId?: string): Promise<OrderReceiptData> => {
    const { t, pick, isAr } = texts(lang);
    const [head, view, { items: rows }, [cashier]] = await Promise.all([
        loadHead(order, lang, order.createdAt ?? new Date()),
        presentOrder(db, order, isAr ? "ar" : "en"),
        loadOrderParts(db, [order.id]),
        order.cashierManId ? db.select({ name: cashierMen.name }).from(cashierMen).where(eq(cashierMen.id, order.cashierManId)).limit(1) : Promise.resolve([]),
    ]);
    const checks = view.dineIn?.checks ?? [];
    const check = checks.find((c) => c.id === checkId);
    if (checkId && !check) throw new NotFound("Check not found");

    const items = rows.filter((r) => r.item.quantity > 0).flatMap(({ item, ...names }) => {
        const part = check?.items ? check.items.find((c) => c.orderItemId === item.id) : undefined;
        if (check?.items && !part) return [];
        const quantity = part?.quantity ?? item.quantity;
        const line = describeLine(item, isAr ? "ar" : "en");
        const options = parseJson<any[]>(item.variations, []), addons = parseJson<any[]>(item.addons, []);
        return [{
            name: pick(names) + weightText(item.orderedWeight, item.weightUnit), quantity, unitPrice: num(item.basePrice),
            total: num(fromCents(Math.round((priceToCents(item.totalPrice) * quantity) / item.quantity))),
            variations: [
                ...line.variations.map((v, i) => ({ name: v.option, price: num(options[i]?.price) })),
                ...line.addons.map((a, i) => ({ name: a.quantity > 1 ? `${a.quantity} x ${a.name}` : a.name, price: num(addons[i]?.price) * a.quantity })),
            ],
            note: item.note,
        }];
    });

    const total = check ? num(check.total) : num(view.totalAmount);
    // جزء بالأصناف: نصيبه من الخصم بنسبة أصنافه، والباقي خدمة وضريبة، فيطابق المجموع إجمالي الجزء
    const subtotal = check?.items ? items.reduce((sum, i) => sum + i.total, 0) : num(view.subtotal);
    const discount = check?.items ? num(((num(view.discountAmount) * subtotal) / (num(view.subtotal) || 1)).toFixed(2)) : num(view.discountAmount);

    const cancelled = order.status === "cancelled", owed = num(view.balance);
    const paid = check ? check.status === "paid" : !owed;
    const payments = check ? view.payments.filter((p) => p.checkId === check.id) : view.payments;
    const notice = cancelled ? t("ملغي", "CANCELLED")
        : order.isPlatformDue ? t("مدفوع عن طريق المنصة", "Paid by the platform")
        : paid ? "" : view.delivery ? t("الدفع عند الاستلام", "Cash on Delivery") : t("غير مدفوع", "NOT PAID");
    const money = (value: string | number) => num(String(value)).toFixed(2);
    const address = view.delivery?.address ?? null;
    // جزء بالأصناف: نصيبه من الخدمة بنسبة أصنافه، والباقي ضريبة
    const extras = total - subtotal + discount;
    const service = !check?.items ? num(view.serviceCharge) : !num(view.taxAmount) ? extras
        : num(view.subtotal) ? Math.min(extras, Math.round((num(view.serviceCharge) * subtotal * 100) / num(view.subtotal)) / 100) : 0;
    return {
        ...head,
        orderNumber: String(order.dailyOrderNumber ?? order.orderNumber),
        notice: [check && t(`جزء ${check.number} من ${checks.length}`, `Check ${check.number} of ${checks.length}`), notice].filter(Boolean).join(" - "),
        customerName: view.customer?.name ?? "",
        customerPhone: String(address?.phone ?? view.customer?.phone ?? ""),
        paymentName: [...new Set(payments.map((p) => p.accountName))].join(" + "),
        info: [
            { label: t("الطاولة", "Table"), value: tableLabel(view.dineIn) },
            { label: t("الضيوف", "Guests"), value: view.dineIn?.guests ? String(view.dineIn.guests) : "" },
            { label: t("الكابتن", "Captain"), value: view.dineIn?.captain?.name ?? "" },
            { label: t("الكاشير", "Cashier"), value: cashier?.name ?? "" },
        ],
        address: view.delivery ? readAddress(address, lang) : null,
        items,
        subtotal, discount,
        tax: orNull((check?.items ? extras - service : num(view.taxAmount)).toFixed(2)),
        deliveryFee: orNull(view.deliveryFee),
        serviceFee: orNull(service.toFixed(2)),
        total,
        totalLabel: check && t("إجمالي الجزء", "This check"),
        payments: [
            ...(check && !check.items ? [{ label: t("إجمالي الطلب", "Order total"), value: money(view.totalAmount) }] : []),
            ...payments.flatMap((p) => [
                { label: p.accountName, value: money(p.tendered ?? p.amount) },
                ...(num(p.change) ? [{ label: t("الباقي", "Change"), value: money(p.change!) }] : []),
            ]),
            ...(num(view.refundedAmount) && !check ? [{ label: t("مرتجع", "Refunded"), value: `-${money(view.refundedAmount)}` }] : []),
            ...(owed && !check && (view.delivery || num(view.paidAmount))
                ? [{ label: view.delivery ? t("المطلوب تحصيله", "Collect cash") : t("المتبقي", "To pay"), value: money(owed), bold: true }] : []),
        ],
    };
};

type CartView = { label: string | null; holdLabel: string | null; customer: { name: string | null; phone: string | null } | null; address: object | null };

/** The check of a cart that is not paid yet. */
export const cartReceipt = async (cart: PosCart, priced: PricedCart, view: CartView, lang: unknown): Promise<OrderReceiptData> => {
    const { t, pick } = texts(lang);
    const cents = (value: number) => num(fromCents(value));
    return {
        ...(await loadHead(cart, lang, new Date())),
        orderNumber: String(cart.dailyOrderNumber ?? view.label ?? "-"),
        notice: t("غير مدفوع", "NOT PAID"),
        customerName: view.customer?.name ?? view.holdLabel ?? "", customerPhone: view.customer?.phone ?? "", paymentName: "",
        address: cart.orderType === "delivery" ? readAddress(view.address, lang) : null,
        items: priced.lines.map((l) => ({
            name: pick(l.food) + weightText(l.weight, l.food.row.weight_unit), quantity: l.input.quantity,
            unitPrice: cents(l.baseCents), total: cents(l.lineCents),
            variations: [
                ...l.options.map((o) => ({ name: pick(o), price: cents(o.cents) })),
                ...l.addons.map((a) => ({ name: a.quantity > 1 ? `${a.quantity} x ${pick(a)}` : pick(a), price: cents(a.cents * a.quantity) })),
            ],
            note: [...l.noteItems.map(pick), l.input.note].filter(Boolean).join(", ") || null,
        })),
        subtotal: cents(priced.subtotal), discount: cents(priced.discount), tax: cents(priced.tax) || null,
        deliveryFee: cents(priced.deliveryFee) || null, serviceFee: cents(priced.serviceCharge) || null, total: cents(priced.total),
    };
};

// ─── Kitchen ticket ──────────────────────────────────────────────────────

export type KitchenQuery = { lang?: string; round?: string; void?: string; reason?: string; copy?: string };

/** void=<itemId>:<quantity>,… — the items the kitchen must stop. */
const readVoids = (value: string | undefined) => (value && value !== "all"
    ? new Map(value.split(",").map((part) => part.split(":")).map(([id, n]) => [id, Number(n)] as const)) : null);

const kitchenPaper = (
    head: Awaited<ReturnType<typeof loadHead>>, q: KitchenQuery, rest: Pick<OrderReceiptData, "orderNumber" | "customerName" | "items" | "info">,
): OrderReceiptData => {
    const { t } = texts(q.lang);
    if (!rest.items.length) throw new NotFound("Nothing to print for the kitchen");
    return {
        ...head, ...rest, kitchen: true, customerPhone: "", paymentName: "", address: null,
        notice: q.void ? t("إلغاء", "VOID") : q.copy ? t("نسخة", "COPY") : q.round ? t(`جولة ${q.round}`, `Round ${q.round}`) : "",
        info: [...(q.void && q.reason ? [{ label: t("السبب", "Reason"), value: q.reason }] : []), ...(rest.info ?? [])],
        subtotal: 0, discount: 0, deliveryFee: null, serviceFee: null, total: 0,
    };
};

/** The kitchen ticket of an order: one round, everything, or what was voided. No prices. */
export const orderKitchenReceipt = async (order: OrderRow, q: KitchenQuery): Promise<OrderReceiptData> => {
    const { lang } = q;
    const { t, pick, isAr } = texts(lang);
    const [head, view, { items: rows }] = await Promise.all([
        loadHead(order, lang, new Date()),
        presentOrder(db, order, isAr ? "ar" : "en"),
        loadOrderParts(db, [order.id]),
    ]);
    const voids = readVoids(q.void);
    return kitchenPaper(head, q, {
        orderNumber: String(order.dailyOrderNumber ?? order.orderNumber),
        customerName: view.customer?.name ?? "",
        info: [
            { label: t("الطاولة", "Table"), value: tableLabel(view.dineIn) },
            { label: t("الضيوف", "Guests"), value: view.dineIn?.guests ? String(view.dineIn.guests) : "" },
            { label: t("الكابتن", "Captain"), value: view.dineIn?.captain?.name ?? "" },
        ],
        items: rows.flatMap(({ item, ...names }) => {
            const quantity = voids ? Math.min(voids.get(item.id) ?? 0, item.voidedQuantity) : item.quantity;
            // المطبخ لا يعرف شيئاً عما لم يُرسل
            if (quantity <= 0 || (view.dineIn && !item.sentAt) || (q.round && !voids && item.round !== Number(q.round))) return [];
            const line = describeLine(item, isAr ? "ar" : "en");
            return [{
                name: pick(names) + weightText(item.orderedWeight, item.weightUnit), quantity, unitPrice: 0, total: 0, note: item.note,
                variations: [
                    ...line.variations.map((v) => ({ name: v.option, price: 0 })),
                    ...line.addons.map((a) => ({ name: a.quantity > 1 ? `${a.quantity} x ${a.name}` : a.name, price: 0 })),
                ],
            }];
        }),
    });
};

/** The kitchen ticket of a cart that is not paid yet, from the copy saved when it was sent. */
export const cartKitchenReceipt = async (cart: PosCart, label: string | null, q: KitchenQuery): Promise<OrderReceiptData> => {
    const { pick } = texts(q.lang);
    const [head, rows] = await Promise.all([
        loadHead(cart, q.lang, new Date()),
        db.select().from(posCartItems).where(eq(posCartItems.cartId, cart.id)).orderBy(asc(posCartItems.sort), asc(posCartItems.createdAt)),
    ]);
    const voids = readVoids(q.void);
    return kitchenPaper(head, q, {
        orderNumber: String(cart.dailyOrderNumber ?? label ?? "-"), customerName: [label, cart.holdLabel].filter(Boolean).join(" "),
        items: rows.flatMap((r) => {
            const sent = parseJson<SentLine | null>(r.sentLine, null);
            const quantity = voids ? Math.min(voids.get(r.id) ?? 0, r.quantity + r.voidedQuantity) : r.removedAt ? 0 : r.quantity;
            if (!sent || quantity <= 0 || (q.round && !voids && r.round !== Number(q.round))) return [];
            return [{
                name: pick(sent.food) + weightText(sent.weight, sent.food.row.weight_unit), quantity, unitPrice: 0, total: 0,
                variations: [
                    ...sent.options.map((o) => ({ name: pick(o), price: 0 })),
                    ...sent.addons.map((a) => ({ name: a.quantity > 1 ? `${a.quantity} x ${pick(a)}` : pick(a), price: 0 })),
                ],
                note: [...sent.noteItems.map(pick), r.note].filter(Boolean).join(", ") || null,
            }];
        }),
    });
};

export const sendReceipt = (res: Response, data: OrderReceiptData, disposition: "inline" | "attachment" = "inline") => {
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `${disposition}; filename="Receipt_${data.orderNumber.replace(/[^\w-]/g, "")}.pdf"`);
    buildOrderReceiptPDF(data, res);
};
