import { parseFilterDate } from "../utils/filterDate";
import { fromCents, toCents } from "./money.helper";

export const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

export interface Day { date: string; weekday: (typeof WEEKDAYS)[number]; start: Date; end: Date }

/** One whole Cairo day, "YYYY-MM-DD". */
export const readDay = (date: string): Day => ({
    date,
    start: parseFilterDate(date, "start"),
    end: parseFilterDate(date, "end"),
    weekday: WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()],
});

export interface CompareOrder {
    id: string;
    userId: string | null;
    totalAmount: string;
    refunded: string;
    offerId: string | null;
    isBundle: boolean;
    discountId?: string | null;
    discountSource?: string | null;
    /** Coupon / first order discount. Food and restaurant discounts are already inside the line prices */
    discountAmount?: string | null;
    createdAt?: Date | null;
}

export interface CompareItem {
    orderId: string;
    foodId: string;
    quantity: number;
    refundedQuantity: number;
    basePrice: string;
    variationsPrice: string | null;
    totalPrice: string;
}

export interface CompareOffer {
    id: string;
    name: string;
    nameAr: string | null;
    price: string;
    foods: { foodId: string; quantity: number }[];
}

// ─── Offers ─────────────────────────────────────────────────────────────────

export interface OfferSale { offerId: string; units: number; cents: number; items: CompareItem[] }

/**
 * Finds the offer lines of one order. order_items has no offer column: checkout writes one line
 * per food of the offer, priced at offer price / number of foods, with no variations price.
 * The offer saved on the order is matched by its foods; any other offer in the same order
 * only when every food and its price match.
 */
export const matchOrderOffers = (order: CompareOrder, items: CompareItem[], offers: CompareOffer[]): OfferSale[] => {
    if (!order.isBundle && !order.offerId) return [];

    const left = new Set(items);
    const sales: OfferSale[] = [];
    const ordered = [...offers].sort((a, b) => Number(b.id === order.offerId) - Number(a.id === order.offerId));

    for (const offer of ordered) {
        if (!offer.foods.length) continue;
        const saved = offer.id === order.offerId;
        const lineCents = Math.round(toCents(offer.price) / offer.foods.length);
        const lines: CompareItem[] = [];
        let units = 0;

        for (const part of offer.foods) {
            const candidates = [...left].filter((i) =>
                i.foodId === part.foodId && !lines.includes(i) && toCents(i.variationsPrice ?? "0") === 0
                && i.quantity % Math.max(1, part.quantity) === 0);
            const line = candidates.find((i) => toCents(i.basePrice) === lineCents) ?? (saved ? candidates[0] : undefined);
            if (!line) continue;
            lines.push(line);
            units = Math.max(units, (line.quantity - line.refundedQuantity) / Math.max(1, part.quantity));
        }

        if (!lines.length || (!saved && lines.length !== offer.foods.length)) continue;
        lines.forEach((l) => left.delete(l));
        sales.push({ offerId: offer.id, units, cents: lines.reduce((t, l) => t + netLineCents(l), 0), items: lines });
    }
    return sales;
};

const netLineCents = (item: CompareItem) =>
    item.quantity ? Math.round((toCents(item.totalPrice) * (item.quantity - item.refundedQuantity)) / item.quantity) : 0;

export interface FoodDiscount {
    /** discount_groups id and discounts id. Both null for the food's own discount */
    groupId: string | null;
    discountId: string | null;
    type: "percentage" | "fixed";
    value: number;
    max: number;
    start: Date | null;
    end: Date | null;
}

/** A food that has an offer price (food.offer_price) or a discount. Sold as a normal line at the lower price. */
export interface FoodDeal { foodId: string; price: string; offerPrice: string | null; discount: FoodDiscount | null }

/** Money taken off one unit that was charged `base` cents */
const savedPerUnit = (base: number, { type, value, max }: FoodDiscount) => {
    const saved = type === "fixed" ? toCents(value) : value < 100 ? Math.round((base * value) / (100 - value)) : 0;
    return max > 0 ? Math.min(saved, toCents(max)) : saved;
};

const discountedPrice = (price: number, { type, value, max }: FoodDiscount) => {
    const off = type === "fixed" ? toCents(value) : Math.round((price * value) / 100);
    return Math.max(0, price - (max > 0 ? Math.min(off, toCents(max)) : off));
};

/**
 * order_items doesn't say why a line was cheaper, so:
 * - offer price: the line was charged the food's offer price
 * - discount: the order saved that discount, or the line was charged the discounted price (POS orders)
 */
export const matchFoodDeal = (order: CompareOrder, item: CompareItem, deal: FoodDeal | undefined) => {
    if (!deal) return null;
    const base = toCents(item.basePrice);
    const price = toCents(deal.price);
    const offerPrice = deal.offerPrice === null ? null : toCents(deal.offerPrice);
    if (offerPrice !== null && offerPrice < price && base === offerPrice) return { type: "food" as const, savedPerUnit: price - base };

    const discount = deal.discount;
    if (!discount) return null;
    const saved = discount.groupId
        ? !!order.discountId && (order.discountId === discount.groupId || order.discountId === discount.discountId)
        : order.discountSource === "food_level";
    const at = order.createdAt?.getTime();
    const running = at === undefined
        || ((!discount.start || discount.start.getTime() <= at) && (!discount.end || discount.end.getTime() >= at));
    if (!saved && !(running && base < price && base === discountedPrice(price, discount))) return null;
    return { type: "discount" as const, savedPerUnit: savedPerUnit(base, discount) };
};

const FOOD_DISCOUNT_SOURCES = ["food_level", "restaurant_discount", "global_discount"];

/** Money taken off one order's lines by food discounts and offer prices, in cents. Bundle lines are left out. */
export const orderProductSavings = (order: CompareOrder, items: CompareItem[], offers: CompareOffer[], deals: FoodDeal[]) => {
    const bundled = new Set(matchOrderOffers(order, items, offers).flatMap((s) => s.items));
    const dealById = new Map(deals.map((d) => [d.foodId, d]));
    return items.filter((i) => !bundled.has(i)).reduce((total, i) =>
        total + (matchFoodDeal(order, i, dealById.get(i.foodId))?.savedPerUnit ?? 0) * (i.quantity - i.refundedQuantity), 0);
};

// ─── Metrics ────────────────────────────────────────────────────────────────

const ratio = (part: number, whole: number) => (whole ? Math.round((part / whole) * 10000) / 100 : 0);
const average = (cents: number, count: number) => fromCents(count ? Math.round(cents / count) : 0);

class Bucket {
    orders = 0;
    guestOrders = 0;
    gross = 0;
    newUserGross = 0;
    offerOrders = 0;
    offerUnits = 0;
    offerCents = 0;
    discountCents = 0;
    newUsers = new Set<string>();

    add(order: CompareOrder, sales: { units: number; cents: number }[], isNewUser: boolean) {
        const net = toCents(order.totalAmount) - toCents(order.refunded);
        this.orders++;
        this.discountCents += toCents(order.discountAmount ?? "0");
        this.gross += net;
        if (!order.userId) {
            this.guestOrders++;
        } else if (isNewUser) {
            this.newUsers.add(order.userId);
            this.newUserGross += net;
        }
        if (order.isBundle || order.offerId || sales.length) this.offerOrders++;
        for (const sale of sales) {
            this.offerUnits += sale.units;
            this.offerCents += sale.cents;
        }
    }

    summary() {
        return {
            newUsers: this.newUsers.size,
            orders: this.orders,
            guestOrders: this.guestOrders,
            grossRevenue: fromCents(this.gross),
            averageOrderGross: average(this.gross, this.orders),
            averageNewUserGross: average(this.newUserGross, this.newUsers.size),
            offerOrders: this.offerOrders,
            offerUnits: this.offerUnits,
            offerRevenue: fromCents(this.offerCents),
            offerRevenueShare: ratio(this.offerCents, this.gross),
            totalDiscount: fromCents(this.discountCents),
        };
    }
}

export type CompareSummary = ReturnType<Bucket["summary"]>;

export interface DayResult {
    summary: CompareSummary;
    items: Map<string, { quantity: number; cents: number }>;
    offers: Map<string, { units: number; cents: number }>;
    foodOffers: Map<string, { units: number; cents: number }>;
    discounts: Map<string, { units: number; cents: number }>;
    unattributedOfferOrders: number;
}

export interface DayInput {
    orders: CompareOrder[];
    items: CompareItem[];
    offers?: CompareOffer[];
    foodDeals?: FoodDeal[];
    /** Customers whose first order at the restaurant is on this day */
    newUserIds?: Set<string>;
    foodIds?: string[];
}

/** With `foodIds`, only orders containing one of them are counted, and only those foods are listed. */
export const buildDay = ({ orders, items, offers = [], foodDeals = [], newUserIds = new Set(), foodIds = [] }: DayInput): DayResult => {
    const dealById = new Map(foodDeals.map((d) => [d.foodId, d]));
    const wanted = new Set(foodIds);
    const byOrder = new Map<string, CompareItem[]>();
    for (const item of items) {
        if (!byOrder.has(item.orderId)) byOrder.set(item.orderId, []);
        byOrder.get(item.orderId)!.push(item);
    }

    const total = new Bucket();
    const itemSales = new Map<string, { quantity: number; cents: number }>();
    const offerSales = new Map<string, { units: number; cents: number }>();
    const foodOfferSales = new Map<string, { units: number; cents: number }>();
    const discountSales = new Map<string, { units: number; cents: number }>();
    let unattributedOfferOrders = 0;

    for (const order of orders) {
        const lines = byOrder.get(order.id) ?? [];
        if (wanted.size && !lines.some((l) => wanted.has(l.foodId))) continue;

        const sales = matchOrderOffers(order, lines, offers);
        if ((order.isBundle || order.offerId) && !sales.length) unattributedOfferOrders++;
        const bundled = new Set(sales.flatMap((s) => s.items));
        const dealSales = lines.filter((l) => !bundled.has(l)).flatMap((l) => {
            const deal = matchFoodDeal(order, l, dealById.get(l.foodId));
            const units = l.quantity - l.refundedQuantity;
            return deal ? [{ type: deal.type, foodId: l.foodId, units, cents: netLineCents(l), saved: deal.savedPerUnit * units }] : [];
        });
        // The order says a food discount was applied but no line shows which food
        if (!dealSales.length && FOOD_DISCOUNT_SOURCES.includes(order.discountSource ?? "")) unattributedOfferOrders++;
        total.add(order, [...sales, ...dealSales], !!order.userId && newUserIds.has(order.userId));
        for (const sale of dealSales) {
            total.discountCents += sale.saved;
            const map = sale.type === "food" ? foodOfferSales : discountSales;
            const entry = map.get(sale.foodId) ?? { units: 0, cents: 0 };
            entry.units += sale.units;
            entry.cents += sale.cents;
            map.set(sale.foodId, entry);
        }
        for (const line of lines) {
            if (wanted.size && !wanted.has(line.foodId)) continue;
            const entry = itemSales.get(line.foodId) ?? { quantity: 0, cents: 0 };
            entry.quantity += line.quantity - line.refundedQuantity;
            entry.cents += netLineCents(line);
            itemSales.set(line.foodId, entry);
        }
        for (const sale of sales) {
            const entry = offerSales.get(sale.offerId) ?? { units: 0, cents: 0 };
            entry.units += sale.units;
            entry.cents += sale.cents;
            offerSales.set(sale.offerId, entry);
        }
    }

    return { summary: total.summary(), items: itemSales, offers: offerSales, foodOffers: foodOfferSales, discounts: discountSales, unattributedOfferOrders };
};

// ─── Comparison ─────────────────────────────────────────────────────────────

/** How `end` differs from `start`. percent is null when start is 0. */
export const change = (end: number, start: number) => ({
    difference: Math.round((end - start) * 100) / 100,
    percent: start ? Math.round(((end - start) / Math.abs(start)) * 10000) / 100 : null,
});

export const compareSummaries = (end: CompareSummary, start: CompareSummary) =>
    Object.fromEntries((Object.keys(end) as (keyof CompareSummary)[])
        .map((key) => [key, change(Number(end[key]), Number(start[key]))])) as Record<keyof CompareSummary, ReturnType<typeof change>>;
