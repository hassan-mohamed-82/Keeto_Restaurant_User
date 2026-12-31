import { and, count, eq } from "drizzle-orm";
import { db } from "../models/connection";
import { couponRestaurants, coupons, couponUsages, type GroupModule } from "../models/schema";
import { AppError } from "../Errors";
import { applyPriorityDiscount } from "../utils/discount";
import { parseJsonArray } from "./localization.helper";
import { resolveOptionAddons } from "./optionAddons.helper";
import { getPosDiscounts, loadPosCatalog, priceToCents, type LocalNames, type PosFood } from "./posCatalog.helper";
import { hasFreeDelivery } from "./posDelivery.helper";
import { serviceChargeOf } from "./posServiceCharge.helper";
import type { ServiceModule } from "./pricing.overrides";
import { resolveOrderTaxes, type TaxLine } from "./tax.helper";
import { computeWeightedLineTotal, validateWeightInput } from "./weightPricing.helper";

export interface CartLineInput {
    id: string;
    foodId: string;
    quantity: number;
    weight: string | null;
    variations: { variationId: string; optionIds: string[] }[];
    addons: { addonId: string; quantity: number }[];
    noteItemIds: string[];
    note: string | null;
    /** Already in the kitchen: its names and prices stay as they were. */
    sent?: SentLine | null;
}

type ResolvedLine = Omit<PricedLine, "baseCents" | "unitCents" | "lineCents">;
/** What a priced line needs from the product after it was sent. */
export type LineFood = LocalNames & { id: string; row: Pick<PosFood["row"], "weight_unit"> };
export type SentLine = Omit<ResolvedLine, "input"> & { baseCents: number; discountIds: string[] };

export interface PricedLine {
    input: CartLineInput;
    food: LineFood;
    weight: string | null;
    /** Base price after the product discount or offer (per unit, or per weight unit). */
    baseCents: number;
    optionsCents: number;
    addonsCents: number;
    unitCents: number;
    lineCents: number;
    options: (LocalNames & { variationId: string; variation: LocalNames; optionId: string; cents: number; priceMode: "fixed" | "per_weight" })[];
    addons: (LocalNames & { addonId: string; cents: number; quantity: number })[];
    noteItems: (LocalNames & { id: string })[];
}

export type CouponRow = typeof coupons.$inferSelect;

export interface PricedCart {
    lines: PricedLine[];
    /** Lines that can't be sold now. Empty unless `lenient`. */
    unavailable: { itemId: string; message: string }[];
    coupon: CouponRow | null;
    couponError: string | null;
    discountIds: string[];
    subtotal: number;
    discount: number;
    tax: number;
    includedTax: number;
    serviceCharge: number;
    deliveryFee: number;
    /** The fee before a free delivery coupon or offer. */
    fullDeliveryFee: number;
    taxLines: TaxLine[];
    total: number;
}

export const unprocessable = (message: string, reason: string, extra: object = {}) =>
    new AppError(message, 422, { reason, ...extra });

/** Checks the choices of one line against the menu. Throws with a message for the cashier. */
const resolveLine = (line: CartLineInput, food: PosFood | undefined): ResolvedLine & { food: PosFood } => {
    const fail = (message: string): never => {
        throw unprocessable(message, "FOOD_UNAVAILABLE", { itemId: line.id, foodId: line.foodId });
    };
    if (!food) return fail("This product is not on the POS menu");
    if (!food.available) fail(`"${food.name}" is not available now`);
    if (food.row.Maximum_Purchase && line.quantity > food.row.Maximum_Purchase) {
        fail(`The maximum quantity of "${food.name}" is ${food.row.Maximum_Purchase}`);
    }

    const chosen = new Map<string, Set<string>>();
    for (const v of line.variations) chosen.set(v.variationId, new Set([...(chosen.get(v.variationId) ?? []), ...v.optionIds]));
    const options: PricedLine["options"] = [];
    const weightOptions: { isWeightGroup: boolean; weightValue: string | null }[] = [];
    for (const variation of food.variations) {
        const ids = chosen.get(variation.id) ?? new Set<string>();
        chosen.delete(variation.id);
        for (const id of ids) {
            const option = variation.options.find((o) => o.id === id);
            if (!option) return fail(`A choice of "${variation.name}" in "${food.name}" is not available`);
            options.push({
                variationId: variation.id, optionId: id, name: option.name, nameAr: option.nameAr, nameFr: option.nameFr,
                variation: { name: variation.name, nameAr: variation.nameAr, nameFr: variation.nameFr },
                cents: option.cents, priceMode: option.priceMode,
            });
            weightOptions.push({ isWeightGroup: variation.isWeightGroup, weightValue: option.weightValue });
        }
        const min = variation.required ? Math.max(1, variation.multi ? variation.min ?? 1 : 1) : 0;
        if (ids.size < min) fail(`Choose "${variation.name}" for "${food.name}"`);
        if (variation.multi && ids.size > 0 && ids.size < (variation.min ?? 0)) fail(`Choose at least ${variation.min} of "${variation.name}"`);
        const max = variation.multi ? variation.max : 1;
        if (max && ids.size > max) fail(`Choose at most ${max} of "${variation.name}"`);
    }
    if (chosen.size) fail(`A choice in "${food.name}" is not available`);

    const quantities = new Map<string, number>();
    for (const a of line.addons) quantities.set(a.addonId, (quantities.get(a.addonId) ?? 0) + a.quantity);
    const rules = resolveOptionAddons({
        config: food.optionAddons, selectedOptionIds: options.map((o) => o.optionId), addonIds: [...quantities.keys()],
    });
    if (rules.error) fail(rules.error);
    const addons = [...quantities].map(([addonId, quantity]) => {
        const addon = food.addons.get(addonId);
        if (!addon) return fail(`An add-on of "${food.name}" is not available`);
        const linked = rules.prices.get(addonId);
        return {
            addonId, quantity, name: addon.name, nameAr: addon.nameAr, nameFr: addon.nameFr,
            cents: linked === undefined ? addon.cents : priceToCents(linked),
        };
    });
    const noteItems = [...new Set(line.noteItemIds)].map((id) => food.noteItems.find((n) => n.id === id)
        ?? fail(`A note of "${food.name}" is not available`));

    let weight: number | null = null;
    try {
        weight = validateWeightInput(food.row, line.weight, weightOptions);
    } catch (err: any) {
        fail(`"${food.name}": ${err.message}`);
    }
    return {
        input: line, food, options, addons, noteItems, weight: weight === null ? null : weight.toFixed(3),
        optionsCents: options.reduce((t, o) => t + o.cents, 0),
        addonsCents: addons.reduce((t, a) => t + a.cents * a.quantity, 0),
    };
};

export const toSentLine = (line: PricedLine, discountIds: string[]): SentLine => ({
    food: { id: line.food.id, name: line.food.name, nameAr: line.food.nameAr, nameFr: line.food.nameFr, row: { weight_unit: line.food.row.weight_unit } },
    weight: line.weight, options: line.options, addons: line.addons, noteItems: line.noteItems,
    optionsCents: line.optionsCents, addonsCents: line.addonsCents, baseCents: line.baseCents, discountIds,
});

const lineTotal = (line: ResolvedLine, baseCents: number) => {
    if (line.weight === null) return (baseCents + line.optionsCents + line.addonsCents) * line.input.quantity;
    const extras = [
        ...line.options.map((o) => ({ price: o.cents / 100, priceMode: o.priceMode })),
        { price: line.addonsCents / 100, priceMode: "fixed" as const },
    ];
    return priceToCents(computeWeightedLineTotal(line.weight, baseCents / 100, extras, line.input.quantity));
};

/** How many times this customer used a coupon. */
export const countCouponUses = async (conn: Pick<typeof db, "select">, couponId: string, userId: string) => {
    const [{ n }] = await conn.select({ n: count() }).from(couponUsages)
        .where(and(eq(couponUsages.couponId, couponId), eq(couponUsages.userId, userId)));
    return n;
};
/** Uses per customer, or null when there is no limit. */
export const couponUserLimit = (c: CouponRow) => (c.userUsageType === "fixed" && c.perUserLimit ? c.perUserLimit : null);

/** Same rules as online checkout. A limit per customer needs the customer on the cart. */
const findCoupon = async (
    code: string, restaurantId: string, subtotal: number, foodIds: string[], orderType: ServiceModule, customerId: string | null
) => {
    const rows = await db.select().from(coupons).where(eq(coupons.code, code));
    const now = new Date();
    let error = "This coupon doesn't exist";
    for (const c of rows) {
        const [link] = c.isGlobal ? [true] : await db.select({ id: couponRestaurants.id }).from(couponRestaurants)
            .where(and(eq(couponRestaurants.couponId, c.id), eq(couponRestaurants.restaurantId, restaurantId))).limit(1);
        if (!link) continue;
        const allowed = parseJsonArray(c.foodIds);
        const limit = couponUserLimit(c);
        if (!c.isActive) error = "This coupon is not active";
        else if (c.startDate && c.startDate > now) error = "This coupon has not started yet";
        else if (c.endDate && c.endDate < now) error = "This coupon has expired";
        else if (c.usageLimit && (c.usedCount ?? 0) >= c.usageLimit) error = "This coupon reached its usage limit";
        else if (limit && !customerId) error = "This coupon is limited per customer. Choose the customer first";
        else if (limit && (await countCouponUses(db, c.id, customerId!)) >= limit) error = "This customer already used this coupon";
        else if (c.discountType === "free_delivery" && orderType !== "delivery") error = "This coupon is for delivery only";
        else if (priceToCents(c.minOrderAmount) > subtotal) error = `This coupon needs an order of ${c.minOrderAmount} or more`;
        else if (allowed.length && !foodIds.some((id) => allowed.includes(id))) error = "This coupon is for other products";
        else return { coupon: c, error: null };
    }
    return { coupon: null, error };
};

/**
 * The only place that prices a POS cart. lenient = report lines and coupons that are no longer
 * valid instead of throwing (opening a held cart).
 */
export const pricePosCart = async (params: {
    restaurantId: string;
    branchId: string;
    orderType: ServiceModule;
    platform: GroupModule | null;
    couponCode: string | null;
    customerId?: string | null;
    /** Fee of the address zone. null = not a delivery, or no address yet. */
    deliveryCents?: number | null;
    lines: CartLineInput[];
    /** What is already on the order (dine-in rounds), for discounts with a minimum. */
    priorCents?: number;
    lenient?: boolean;
}): Promise<PricedCart> => {
    const { restaurantId, branchId, orderType, platform, couponCode, lenient } = params;
    const [{ foods }, discounts] = await Promise.all([
        loadPosCatalog({ restaurantId, branchId, orderType, platform, foodIds: [...new Set(params.lines.filter((l) => !l.sent).map((l) => l.foodId))] }),
        getPosDiscounts(restaurantId),
    ]);

    const unavailable: PricedCart["unavailable"] = [];
    const resolved: (ReturnType<typeof resolveLine> | (ResolvedLine & { fixedCents: number }))[] = [];
    for (const line of params.lines) {
        if (line.sent) {
            const { baseCents, discountIds: _ids, ...sent } = line.sent;
            resolved.push({ ...sent, input: line, fixedCents: baseCents });
            continue;
        }
        try {
            resolved.push(resolveLine(line, foods.get(line.foodId)));
        } catch (err: any) {
            if (!lenient || !(err instanceof AppError)) throw err;
            unavailable.push({ itemId: line.id, message: err.message });
        }
    }

    // الخصومات لها حد أدنى للطلب، فنحسب الإجمالي قبلها أولاً (مثل الطلب الأونلاين)
    const before = resolved.reduce((t, l) => t + lineTotal(l, "fixedCents" in l ? l.fixedCents : l.food.offerCents ?? l.food.cents), params.priorCents ?? 0);
    const state = { remainingMaxDiscounts: new Map<string, number>(), appliedDiscounts: new Set<string>() };
    const lines = resolved.map((l): PricedLine => {
        const baseCents = "fixedCents" in l ? l.fixedCents : l.food.offerCents ?? Math.round(applyPriorityDiscount(
            { id: l.food.id, discountType: l.food.row.discount_type, discountValue: l.food.row.discount_value },
            l.food.cents / 100, before / 100, discounts, state, true
        ).price * 100);
        const lineCents = lineTotal(l, baseCents);
        return { ...l, baseCents, lineCents, unitCents: Math.round(lineCents / l.input.quantity) };
    });
    const subtotal = lines.reduce((t, l) => t + l.lineCents, 0);

    let discount = 0;
    let coupon: CouponRow | null = null;
    let couponError: string | null = null;
    if (couponCode) {
        const found = await findCoupon(couponCode, restaurantId, subtotal, lines.map((l) => l.food.id), orderType, params.customerId ?? null);
        if (!found.coupon && !lenient) throw unprocessable(found.error!, "COUPON_INVALID");
        coupon = found.coupon;
        couponError = found.error;
        if (coupon && coupon.discountType !== "free_delivery") {
            discount = coupon.discountType === "percentage"
                ? Math.round((subtotal * Number(coupon.discountValue)) / 100)
                : priceToCents(coupon.discountValue);
            const max = priceToCents(coupon.maxDiscount);
            if (coupon.discountType === "percentage" && max > 0) discount = Math.min(discount, max);
            discount = Math.min(discount, subtotal);
        }
    }

    const fullDeliveryFee = params.deliveryCents ?? 0;
    const free = fullDeliveryFee > 0 && (coupon?.discountType === "free_delivery"
        || await hasFreeDelivery(restaurantId, branchId, subtotal, params.customerId ?? null));
    const deliveryFee = free ? 0 : fullDeliveryFee;

    // الضريبة على المبلغ بعد خصم الكوبون
    const share = subtotal > 0 ? (subtotal - discount) / subtotal : 0;
    const taxes = await resolveOrderTaxes({
        restaurantId, branchId, orderSource: "pos",
        items: lines.map((l) => ({ foodId: l.food.id, totalPrice: (l.lineCents * share) / 100 })),
    });
    const tax = priceToCents(taxes.taxAmount);
    const serviceCharge = await serviceChargeOf(db, { restaurantId, branchId, orderType, isPlatform: !!platform }, subtotal - discount);
    return {
        lines, unavailable, coupon, couponError, subtotal, discount, tax,
        discountIds: [
            ...discounts.filter((d) => state.appliedDiscounts.has(d.discount.id)).map((d) => d.discount.discountId),
            ...params.lines.flatMap((l) => l.sent?.discountIds ?? []),
        ]
            .filter((id, i, all) => all.indexOf(id) === i),
        includedTax: priceToCents(taxes.includedTaxAmount), taxLines: taxes.taxes,
        serviceCharge, deliveryFee, fullDeliveryFee, total: subtotal - discount + serviceCharge + tax + deliveryFee,
    };
};
