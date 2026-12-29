// Pure rules of "edit a customer's order" (no DB): see services/orderEdit.service.ts and docs/order-edit.md
import { parseJsonArray } from "./localization.helper";
import { splitWeightedLineTotal } from "./weightPricing.helper";

export const roundMoney = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;
export const toNumber = (v: unknown): number => Number(v ?? 0) || 0;

/** Same stages in which the customer can cancel and the order can move to another branch. */
export const EDITABLE_ORDER_STATUSES = ["pending", "accepted"];

/** The price columns of an order item. */
export interface StoredLine {
    quantity: number;
    basePrice: string | null;
    variationsPrice: string | null;
    addonsPrice: string | null;
    totalPrice: string;
    variations: unknown;
    addons: unknown;
    orderedWeight: string | null;
    finalWeight: string | null;
}

export const getOptionIds = (variations: any[]): string[] =>
    variations.map((v) => v?.optionId || v?.option_id).filter(Boolean).map(String);

/** Same ids with the same repetitions, in any order. */
export const sameIds = (a: string[], b: string[]): boolean =>
    a.length === b.length && [...a].sort().join() === [...b].sort().join();

/** Prices weighted and unit lines like checkout. For a weighted line the options / addons parts are for the whole line. */
export const priceLine = (p: {
    base: number;
    weight: string | number | null;
    quantity: number;
    variations: any[];
    addons: any[];
}): { variationsPrice: number; addonsPrice: number; totalPrice: number } => {
    const varPrice = (v: any) => toNumber(v.additionalPrice ?? v.price);
    if (p.weight !== null) {
        const split = splitWeightedLineTotal(
            p.weight,
            p.base,
            p.variations.map((v) => ({ price: varPrice(v), priceMode: v.priceMode || "fixed" })),
            p.addons.map((a) => ({ price: toNumber(a.price), priceMode: "fixed" as const })),
            p.quantity
        );
        return {
            variationsPrice: Number(split.variationsPortion),
            addonsPrice: Number(split.addonsPortion),
            totalPrice: Number(split.total),
        };
    }
    const variationsPrice = p.variations.reduce((s, v) => s + varPrice(v), 0);
    const addonsPrice = p.addons.reduce((s, a) => s + toNumber(a.price), 0);
    return { variationsPrice, addonsPrice, totalPrice: roundMoney((p.base + variationsPrice + addonsPrice) * p.quantity) };
};

/** New quantity of a line the customer already ordered: always at the price saved on the order. */
export const changeQuantity = (line: StoredLine, quantity: number) => {
    const saved = {
        variationsPrice: toNumber(line.variationsPrice),
        addonsPrice: toNumber(line.addonsPrice),
        totalPrice: toNumber(line.totalPrice),
    };
    if (quantity === line.quantity) return saved;
    const weight = line.finalWeight ?? line.orderedWeight;
    if (weight !== null) {
        return priceLine({
            base: toNumber(line.basePrice), weight, quantity,
            variations: parseJsonArray(line.variations), addons: parseJsonArray(line.addons),
        });
    }
    const unit = toNumber(line.basePrice) + saved.variationsPrice + saved.addonsPrice;
    return { ...saved, totalPrice: roundMoney(unit * quantity) };
};

export interface CouponRule {
    discountType: string;
    discountValue: string | null;
    maxDiscount: string | null;
    minOrderAmount: string | null;
    foodIds: unknown;
}

/**
 * The coupon already used on the order, on the new items. Dates and usage limits are not checked again
 * (this order holds that use); the minimum and the eligible products are.
 */
export const applyCoupon = (
    coupon: CouponRule,
    items: { foodId: string; totalPrice: number }[],
    subtotal: number
): { amount: number; freeDelivery: boolean; error: string | null } => {
    const fail = (error: string) => ({ amount: 0, freeDelivery: false, error });
    const min = toNumber(coupon.minOrderAmount);
    if (min > 0 && subtotal < min) return fail(`The coupon on this order needs a subtotal of at least ${min.toFixed(2)}`);

    const allowed = parseJsonArray(coupon.foodIds).map(String);
    const eligible = allowed.length ? items.filter((i) => allowed.includes(i.foodId)) : items;
    if (allowed.length && eligible.length === 0) return fail("The coupon on this order is only valid for products that are no longer in it");

    if (coupon.discountType === "free_delivery") return { amount: 0, freeDelivery: true, error: null };
    const base = allowed.length ? roundMoney(eligible.reduce((s, i) => s + i.totalPrice, 0)) : subtotal;
    let amount = toNumber(coupon.discountValue);
    if (coupon.discountType === "percentage") {
        amount = base * (amount / 100);
        const max = toNumber(coupon.maxDiscount);
        if (max > 0) amount = Math.min(amount, max);
    }
    return { amount: roundMoney(Math.min(amount, base)), freeDelivery: false, error: null };
};

export const firstOrderAmount = (
    d: { discountType: string; discountValue: string; maxDiscountAmount: string | null },
    base: number
): number => {
    let amount = toNumber(d.discountValue);
    if (d.discountType === "percentage") {
        amount = base * (amount / 100);
        const cap = toNumber(d.maxDiscountAmount);
        if (cap > 0) amount = Math.min(amount, cap);
    }
    return Math.max(0, roundMoney(Math.min(amount, base)));
};

/** Discount given by the admin (orders.discount_source = "manual"). */
export interface ManualDiscount {
    type: "percentage" | "fixed_amount";
    value: number;
}

/** It is taken from what the items cost after every other discount. */
export const manualDiscountAmount = (d: ManualDiscount, base: number): number =>
    roundMoney(Math.max(0, Math.min(d.type === "percentage" ? base * (d.value / 100) : d.value, base)));

/**
 * The order stores one discount amount for everything. This gives the part that is not the manual discount,
 * or null when the manual discount took all that was left, so the parts can't be told apart.
 */
export const discountWithoutManual = (d: ManualDiscount, discountAmount: number, subtotal: number): number | null => {
    if (discountAmount >= subtotal) return null;
    if (d.type === "fixed_amount") return Math.max(0, roundMoney(discountAmount - d.value));
    const rate = d.value / 100;
    const rest = discountAmount - rate * subtotal;
    // The amount was rounded to 2 decimals: a difference that small is not another discount
    return rest < 0.011 ? 0 : roundMoney(rest / (1 - rate));
};

/** Delivery fee after the edit. The address and the branch don't change, so only "free or not" can. */
export const resolveDeliveryFee = (p: {
    currentFee: number;
    /** Fee of the address zone, used when delivery was free until now. */
    fullFee: number;
    hadFreeCoupon: boolean;
    hasFreeCoupon: boolean;
    oldSubtotal: number;
    newSubtotal: number;
    /** The restaurant's running free delivery offer for this customer and branch, if any. */
    offerMinimum: number | null;
}): number => {
    if (p.hasFreeCoupon) return 0;
    if (p.offerMinimum !== null && p.newSubtotal >= p.offerMinimum) return 0;
    if (p.currentFee > 0) return p.currentFee;
    if (p.hadFreeCoupon) return p.fullFee;
    // Free because of the offer: lost only when this edit goes below its minimum
    const lostOffer = p.offerMinimum !== null && p.oldSubtotal >= p.offerMinimum;
    return lostOffer ? p.fullFee : 0;
};

export const orderTotal = (p: { subtotal: number; deliveryFee: number; serviceFee: number; tax: number; discount: number }): number =>
    Math.max(0, roundMoney(p.subtotal + p.deliveryFee + p.serviceFee + p.tax - p.discount));
